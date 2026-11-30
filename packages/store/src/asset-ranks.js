import { gzipSync, gunzipSync } from 'node:zlib';
import { MINUTE } from './candles.js';

const MAX_RANKS = 32_768;
const COMPACT_MS = 3 * MINUTE;

/** Journal live ranks without rewriting the asset indexes on every compaction. */
export function assetRanks({ writer, reader, transaction, inTransaction, onRollback, deferred }) {
  const save = writer.prepare('UPDATE assets SET rank=:rank WHERE id=:asset AND rank IS NOT :rank');
  if (!deferred) return { get: (_asset, saved) => saved, set: (asset, rank) => save.run({ asset, rank }), materialize() {} };

  writer.exec(`CREATE TABLE IF NOT EXISTS store_rank_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`);
  const append = writer.prepare('INSERT INTO store_rank_batches(data) VALUES (?)');
  const erase = writer.prepare('DELETE FROM store_rank_batches');
  const rankOf = writer.prepare('SELECT rank FROM assets WHERE id=?');
  const current = new Map(), staged = new Map();
  let batches = 0, started = performance.now(), compaction;
  const loadBatches = reader.prepare('SELECT data FROM store_rank_batches ORDER BY id');
  for (const { data } of loadBatches.iterate()) {
    for (const [asset, rank] of JSON.parse(gunzipSync(data, { maxOutputLength: 12 * 1024 ** 2 }))) current.set(asset, rank);
    batches++;
  }

  const rank = (asset, saved) => current.has(asset) ? current.get(asset) : saved;
  reader.function('segment_asset_rank', rank);
  writer.function('segment_asset_rank', rank);

  function compact() {
    for (const [asset, rank] of current) save.run({ asset, rank });
    erase.run();
  }
  function persist(ranks) {
    append.run(gzipSync(JSON.stringify([...ranks]), { level: 1 }));
  }
  function clear() {
    current.clear();
    staged.clear();
    batches = 0;
    started = performance.now();
  }
  const queued = deferred.group('asset ranks', () => {
    if (!staged.size) return;
    onRollback(() => { compaction = undefined; });
    if (current.size >= MAX_RANKS / 2) {
      compact();
      compaction = 'materialize';
    } else if (batches >= 35 || performance.now() - started >= COMPACT_MS) {
      erase.run();
      persist(current);
      compaction = 'snapshot';
    } else persist(staged);
  }, () => {
    if (compaction === 'materialize') clear();
    else if (compaction === 'snapshot') {
      staged.clear();
      batches = 1;
      started = performance.now();
    } else if (staged.size) { staged.clear(); batches++; }
    compaction = undefined;
  });

  function set(asset, next) {
    const old = current.has(asset) ? { rank: current.get(asset) } : rankOf.get(asset);
    if (!old || old.rank === next) return;
    // This ceiling also bounds the amount decoded during restart.
    if (!current.has(asset) && current.size >= MAX_RANKS) {
      save.run({ asset, rank: next });
      return;
    }
    const committed = current.has(asset), previous = staged.get(asset), dirty = staged.has(asset);
    current.set(asset, next);
    staged.set(asset, next);
    onRollback(() => {
      if (committed) current.set(asset, old.rank);
      else current.delete(asset);
      if (dirty) staged.set(asset, previous);
      else staged.delete(asset);
    });
    if (!queued.get(1)) queued.set(1, true);
  }

  return {
    get: rank,
    set,
    materialize() {
      if (inTransaction() || (!current.size && !batches)) return;
      transaction(compact);
      clear();
    },
  };
}
