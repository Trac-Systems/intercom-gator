import { gzipSync, gunzipSync } from 'node:zlib';
import { PROJECTION_COMPACT_BATCHES, PROJECTION_COMPACT_MS } from './deferred-writes.js';

const MAX_ASSETS = 32_768;

/** Asset visibility and activity share one durable stream. Keep recent values
 * immediately visible and coalesce updates across price rebuilds. */
export function marketProjection({ writer, reader, transaction, inTransaction, onRollback, deferred }, activity, visibility) {
  if (!deferred) return;
  writer.exec(`CREATE TABLE IF NOT EXISTS store_market_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`);
  const append = writer.prepare('INSERT INTO store_market_batches(data) VALUES (?)');
  const erase = writer.prepare('DELETE FROM store_market_batches');
  const current = new Map(), dirty = new Map();
  let batches = 0, started = performance.now(), compacted = false;

  const loadBatches = reader.prepare('SELECT data FROM store_market_batches ORDER BY id');
  for (const { data } of loadBatches.iterate()) {
    for (const row of JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 }))) current.set(row.asset, row);
    batches++;
  }

  function apply(row) {
    if (row.activity !== undefined) activity.run({ asset: row.asset, at: row.activity });
    if (row.visibility) visibility.run(row.visibility);
  }
  function compact() {
    for (const row of current.values()) apply(row);
    erase.run();
  }
  function clear() {
    current.clear();
    dirty.clear();
    batches = 0;
    started = performance.now();
  }
  const pending = deferred.group('market list', () => {
    if (!dirty.size) return;
    compacted = batches >= PROJECTION_COMPACT_BATCHES || performance.now() - started >= PROJECTION_COMPACT_MS ||
      current.size >= MAX_ASSETS / 2;
    if (compacted) compact();
    else append.run(gzipSync(JSON.stringify([...dirty.values()]), { level: 1 }));
    onRollback(() => { compacted = false; });
  }, () => {
    if (compacted) { clear(); compacted = false; }
    else if (dirty.size) { dirty.clear(); batches++; }
  });

  function set(asset, updates) {
    const old = current.get(asset);
    const row = { asset, ...old, ...updates };
    if (!old && current.size >= MAX_ASSETS) {
      apply(row);
      return;
    }
    const previous = dirty.get(asset);
    current.set(asset, row);
    dirty.set(asset, row);
    onRollback(() => {
      if (old) current.set(asset, old);
      else current.delete(asset);
      if (previous) dirty.set(asset, previous);
      else dirty.delete(asset);
    });
    if (!pending.get(1)) pending.set(1, true);
  }

  return {
    get: asset => current.get(asset),
    set,
    materialize(maxRows = Infinity) {
      if (inTransaction() || current.size > maxRows || (!current.size && !batches)) return;
      transaction(compact);
      clear();
    },
  };
}
