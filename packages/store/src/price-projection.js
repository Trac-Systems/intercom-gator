import { gzipSync, gunzipSync } from 'node:zlib';
import { PROJECTION_COMPACT_MS } from './deferred-writes.js';

export const PRICE_FIELDS = ['asset','price','at','change1h','change24h','change7d','volume24h','marketCap',
  'fdv','trust','agents','exchanges','trending','floor','floorCurrency'];
const MAX_ASSETS = 524_288;
const MAX_JOURNAL_ROWS = 262_144;
const BUCKETS = 256;
const FRAME_ROWS = 512;
const TYPES = ['TEXT','TEXT','INTEGER','REAL','REAL','REAL','REAL','REAL','REAL','TEXT','INTEGER','INTEGER','REAL','TEXT','TEXT'];

function encode(row) {
  return row.map(value => typeof value === 'number' && !Number.isFinite(value) ? String(value) : value);
}

function decode(row) {
  return row.map((value, i) => TYPES[i] === 'REAL' && typeof value === 'string' ? Number(value) : value);
}

function bucketOf(asset, at) {
  let hash = 2166136261;
  for (let i = 0; i < asset.length; i++) hash = Math.imul(hash ^ asset.charCodeAt(i), 16777619);
  // Retired legacy prices share their own buckets so active prices do not
  // rewrite their tombstones at every checkpoint.
  return (hash & (BUCKETS - 1)) + (at === null ? BUCKETS : 0);
}

function pack(rows) {
  return gzipSync(JSON.stringify(rows), { level: 1 });
}

export function priceProjection({ writer, reader, deferred, onRollback, transaction, inTransaction }, save, erase) {
  writer.exec(`CREATE TABLE IF NOT EXISTS store_price_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS store_price_packs (
    bucket INTEGER NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(bucket, part)
  ) STRICT, WITHOUT ROWID;`);
  reader.exec(`PRAGMA query_only=OFF;
  ATTACH DATABASE ':memory:' AS price_buffer;
  CREATE TABLE price_buffer.price_deltas (
    ${PRICE_FIELDS.map((name, i) => name + ' ' + TYPES[i]).join(',')},
    priceReal REAL GENERATED ALWAYS AS (CAST(price AS REAL)) STORED,
    bucket INTEGER NOT NULL,
    PRIMARY KEY(asset)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX price_buffer.price_deltas_bucket ON price_deltas(bucket);
  CREATE INDEX price_buffer.price_deltas_by_time ON price_deltas(at,asset);
  CREATE TEMP VIEW prices AS
  SELECT p.* FROM main.prices p WHERE NOT EXISTS (SELECT 1 FROM price_deltas d WHERE d.asset=p.asset)
  UNION ALL SELECT d.asset,d.price,d.priceReal,d.at,d.change1h,d.change24h,d.change7d,d.volume24h,d.marketCap,
    d.fdv,d.trust,d.agents,d.exchanges,d.trending,d.floor,d.floorCurrency FROM price_deltas d
    JOIN main.assets a ON a.id=d.asset WHERE d.at IS NOT NULL;`);
  const placeholders = PRICE_FIELDS.map(() => '?').join(',');
  const overlay = reader.prepare(`INSERT OR REPLACE INTO price_deltas (${PRICE_FIELDS},bucket) VALUES (${placeholders},?)`);
  const show = (row, bucket = bucketOf(row[0], row[2])) => overlay.run(...row, bucket);
  const get = reader.prepare(`SELECT ${PRICE_FIELDS},bucket FROM price_deltas WHERE asset=?`);
  const hide = reader.prepare('DELETE FROM price_deltas WHERE asset=?');
  const stored = writer.prepare(`SELECT ${PRICE_FIELDS} FROM prices WHERE asset=?`);
  const hasLegacy = writer.prepare('SELECT 1 FROM prices WHERE asset=?');
  const registered = writer.prepare('SELECT 1 FROM assets WHERE id=?');
  const append = writer.prepare('INSERT INTO store_price_batches(data) VALUES (?)');
  const clearBatches = writer.prepare('DELETE FROM store_price_batches');
  const savePack = writer.prepare('INSERT INTO store_price_packs(bucket,part,data) VALUES (?,?,?)');
  const clearPack = writer.prepare('DELETE FROM store_price_packs WHERE bucket=?');
  const packedRows = reader.prepare(`SELECT ${PRICE_FIELDS} FROM price_deltas WHERE bucket=? ORDER BY asset`);
  const dataVersion = writer.prepare('PRAGMA main.data_version');
  let version = dataVersion.get().data_version, adjustment = 0;
  const dirty = new Map(), journalBuckets = new Set();
  let count = 0, journalRows = 0, started = performance.now(), discarded;

  const unpack = data => JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 }));
  const loadPacks = writer.prepare('SELECT data FROM store_price_packs ORDER BY bucket,part');
  for (const { data } of loadPacks.iterate()) {
    for (const row of unpack(data)) {
      show(decode(row));
      count++;
    }
  }

  function touch(buckets, before, after) {
    if (before !== undefined) buckets.add(before);
    buckets.add(after);
  }
  const loadBatches = writer.prepare('SELECT data FROM store_price_batches ORDER BY id');
  for (const { data } of loadBatches.iterate()) {
    for (const row of unpack(data)) {
      const previous = get.get(row[0]), bucket = bucketOf(row[0], row[2]);
      if (!previous) count++;
      show(decode(row), bucket);
      touch(journalBuckets, previous?.bucket, bucket);
      journalRows++;
    }
  }
  if (count) adjustment = undefined;

  // The adjustment only depends on the presence of a legacy price or asset.
  // Ordinary quote updates can move time and visibility without changing it.
  const buffered = reader.prepare('SELECT 1 FROM price_deltas WHERE asset=?');
  writer.function('invalidate_price_projection_count', asset => {
    if (adjustment !== undefined && buffered.get(asset)) adjustment = undefined;
    return null;
  });
  for (const [table, key] of [['assets', 'id'], ['prices', 'asset']]) {
    writer.exec(`CREATE TEMP TRIGGER price_count_${table}_insert AFTER INSERT ON main.${table}
      BEGIN SELECT invalidate_price_projection_count(new.${key}); END;
    CREATE TEMP TRIGGER price_count_${table}_delete AFTER DELETE ON main.${table}
      BEGIN SELECT invalidate_price_projection_count(old.${key}); END;
    CREATE TEMP TRIGGER price_count_${table}_update AFTER UPDATE OF ${key} ON main.${table}
      WHEN old.${key} IS NOT new.${key} BEGIN
        SELECT invalidate_price_projection_count(old.${key});
        SELECT invalidate_price_projection_count(new.${key});
      END;`);
  }

  function values(row) { return PRICE_FIELDS.map(field => row[field] ?? null); }
  function compact(buckets) {
    const removed = [];
    for (const bucket of buckets) {
      clearPack.run(bucket);
      let rows = [], part = 0;
      for (const row of packedRows.iterate(bucket)) {
        // A tombstone only needs to outlive the packed or journaled price it
        // supersedes when there is also a legacy row to mask.
        if (row.at === null && !hasLegacy.get(row.asset)) {
          removed.push(row.asset);
          continue;
        }
        rows.push(encode(values(row)));
        if (rows.length === FRAME_ROWS) {
          savePack.run(bucket, part++, pack(rows));
          rows = [];
        }
      }
      if (rows.length) savePack.run(bucket, part, pack(rows));
    }
    clearBatches.run();
    return removed;
  }
  function reset(removed) {
    for (const asset of removed) hide.run(asset);
    count -= removed.length;
    dirty.clear();
    journalBuckets.clear();
    journalRows = 0;
    started = performance.now();
  }
  function touchedBuckets() {
    const buckets = new Set(journalBuckets);
    for (const { before, after } of dirty.values()) touch(buckets, before, after);
    return buckets;
  }
  const queue = deferred.group('price snapshots', () => {
    if (!dirty.size) return;
    const compactDue = journalRows + dirty.size >= MAX_JOURNAL_ROWS || performance.now() - started >= PROJECTION_COMPACT_MS;
    onRollback(() => { discarded = undefined; });
    if (compactDue) discarded = compact(touchedBuckets());
    else {
      const assets = [...dirty.keys()].sort();
      for (let i = 0; i < assets.length; i += FRAME_ROWS) {
        const rows = assets.slice(i, i + FRAME_ROWS).map(asset => encode(values(get.get(asset))));
        append.run(pack(rows));
      }
    }
  }, () => {
    if (discarded) { reset(discarded); discarded = undefined; }
    else {
      for (const { before, after } of dirty.values()) touch(journalBuckets, before, after);
      journalRows += dirty.size;
      dirty.clear();
    }
  });

  function stage(asset, row, pending, previous) {
    if (row && previous && PRICE_FIELDS.every((field, i) => previous[field] === row[i])) return 0;
    if (!pending && count >= MAX_ASSETS) {
      return row ? save.run(...row).changes : erase.run(asset).changes;
    }
    const bucket = bucketOf(asset, row?.[2] ?? null);
    show(row ?? values({ asset }), bucket);
    if (!pending) count++;
    const prior = dirty.get(asset);
    // The usual book row already has the SQLite column types. A caller can
    // also pass coercible values (such as numeric text), which SQLite checks
    // and normalizes before comparing with the previous row.
    const typed = !row || row.every((value, i) => value === null || (TYPES[i] === 'TEXT' ? typeof value === 'string' :
      typeof value === 'number' && !Number.isNaN(value)));
    const normalized = !typed && get.get(asset);
    if (normalized && previous && PRICE_FIELDS.every(field => previous[field] === normalized[field])) {
      if (pending) show(values(pending), pending.bucket);
      else { hide.run(asset); count--; }
      return 0;
    }
    dirty.set(asset, { before: prior ? prior.before : pending?.bucket, after: bucket });
    const change = Number(row !== null) - Number(previous?.at != null);
    const counted = change && (row !== null || !pending || !!registered.get(asset));
    if (counted && adjustment !== undefined) adjustment += change;
    onRollback(() => {
      if (pending) show(values(pending), pending.bucket);
      else { hide.run(asset); count--; }
      if (prior) dirty.set(asset, prior);
      else dirty.delete(asset);
      if (counted && adjustment !== undefined) adjustment -= change;
    });
    if (!queue.get(1)) queue.set(1, true);
    return 1;
  }
  const current = asset => get.get(asset) ?? stored.get(asset);
  return {
    get: current,
    countWithAdjustment(read) {
      if (inTransaction()) return read(null);
      const currentVersion = dataVersion.get().data_version;
      if (currentVersion !== version) { version = currentVersion; adjustment = undefined; }
      const counts = read(adjustment ?? null);
      if (dataVersion.get().data_version !== currentVersion) {
        adjustment = undefined;
        return read(null);
      }
      adjustment = counts.adjustment;
      return counts;
    },
    save(row, replace) {
      const [asset,,at] = row, pending = get.get(asset), old = pending ?? stored.get(asset);
      if (old?.at != null && old.at > at && !replace) return { changes: 0, at: old.at };
      // A legacy row has a foreign key to assets. A buffered row still needs
      // the check, since a later asset deletion can hide it from the view.
      const known = (!pending && old) || registered.get(asset);
      const changes = known ? stage(asset, row, pending, old) : save.run(...row).changes;
      return { changes, at };
    },
    remove(asset) {
      const pending = get.get(asset), old = pending ?? stored.get(asset);
      return old?.at != null ? stage(asset, null, pending, old) : 0;
    },
    clearMarketCap(asset) {
      const pending = get.get(asset), old = pending ?? stored.get(asset);
      if (old?.marketCap != null) return stage(asset, values({ ...old, marketCap: null }), pending, old);
      return 0;
    },
    materialize() {
      if (inTransaction() || (!dirty.size && !journalRows)) return;
      reset(transaction(() => compact(touchedBuckets())));
    },
  };
}
