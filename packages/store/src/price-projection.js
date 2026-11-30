import { gzipSync, gunzipSync } from 'node:zlib';
import { PROJECTION_COMPACT_BATCHES, PROJECTION_COMPACT_MS } from './deferred-writes.js';

export const PRICE_FIELDS = ['asset','price','at','change1h','change24h','change7d','volume24h','marketCap',
  'fdv','trust','agents','exchanges','trending','floor','floorCurrency'];
const MAX_ASSETS = 32_768;
const FRAME_ROWS = 512;
const TYPES = ['TEXT','TEXT','INTEGER','REAL','REAL','REAL','REAL','REAL','REAL','TEXT','INTEGER','INTEGER','REAL','TEXT','TEXT'];

function encode(row) {
  return row.map(value => typeof value === 'number' && !Number.isFinite(value) ? String(value) : value);
}

function decode(row) {
  return row.map((value, i) => TYPES[i] === 'REAL' && typeof value === 'string' ? Number(value) : value);
}

export function priceProjection({ writer, reader, deferred, onRollback, transaction, inTransaction }, save, erase) {
  writer.exec(`CREATE TABLE IF NOT EXISTS store_price_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`);
  reader.exec(`PRAGMA query_only=OFF;
  ATTACH DATABASE ':memory:' AS price_buffer;
  CREATE TABLE price_buffer.price_deltas (
    ${PRICE_FIELDS.map((name, i) => name + ' ' + TYPES[i]).join(',')},
    priceReal REAL GENERATED ALWAYS AS (CAST(price AS REAL)) STORED,
    PRIMARY KEY(asset)
  ) STRICT, WITHOUT ROWID;
  CREATE TEMP VIEW prices AS
  SELECT p.* FROM main.prices p WHERE NOT EXISTS (SELECT 1 FROM price_deltas d WHERE d.asset=p.asset)
  UNION ALL SELECT asset,price,priceReal,at,change1h,change24h,change7d,volume24h,marketCap,
    fdv,trust,agents,exchanges,trending,floor,floorCurrency FROM price_deltas WHERE at IS NOT NULL;`);
  const placeholders = PRICE_FIELDS.map(() => '?').join(',');
  const show = reader.prepare(`INSERT OR REPLACE INTO price_deltas (${PRICE_FIELDS}) VALUES (${placeholders})`);
  const get = reader.prepare(`SELECT ${PRICE_FIELDS} FROM price_deltas WHERE asset=?`);
  const hide = reader.prepare('DELETE FROM price_deltas WHERE asset=?');
  const clearOverlay = reader.prepare('DELETE FROM price_deltas');
  const stored = writer.prepare(`SELECT ${PRICE_FIELDS} FROM prices WHERE asset=?`);
  const registered = writer.prepare('SELECT 1 FROM assets WHERE id=?');
  const append = writer.prepare('INSERT INTO store_price_batches(data) VALUES (?)');
  const clearBatches = writer.prepare('DELETE FROM store_price_batches');
  const dirty = new Set();
  let count = 0, batches = 0, started = performance.now(), compacted = false;

  const loadBatches = writer.prepare('SELECT data FROM store_price_batches ORDER BY id');
  for (const { data } of loadBatches.iterate()) {
    for (const values of JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 }))) {
      if (!get.get(values[0])) count++;
      show.run(...decode(values));
    }
    batches++;
  }

  function values(row) { return PRICE_FIELDS.map(field => row[field] ?? null); }
  function compact() {
    const deltas = reader.prepare('SELECT * FROM price_deltas ORDER BY asset');
    for (const row of deltas.iterate()) {
      if (row.at === null) erase.run(row.asset);
      else if (registered.get(row.asset)) save.run(...values(row));
    }
    clearBatches.run();
  }
  function reset() {
    clearOverlay.run();
    dirty.clear();
    count = batches = 0;
    started = performance.now();
  }
  const queue = deferred.group('price snapshots', () => {
    if (!dirty.size) return;
    compacted = batches >= PROJECTION_COMPACT_BATCHES || performance.now() - started >= PROJECTION_COMPACT_MS ||
      count >= MAX_ASSETS * 0.75;
    if (compacted) compact();
    else {
      const assets = [...dirty].sort();
      for (let i = 0; i < assets.length; i += FRAME_ROWS) {
        const rows = assets.slice(i, i + FRAME_ROWS).map(asset => encode(values(get.get(asset))));
        append.run(gzipSync(JSON.stringify(rows), { level: 1 }));
      }
    }
    onRollback(() => { compacted = false; });
  }, () => {
    if (compacted) { reset(); compacted = false; }
    else if (dirty.size) { dirty.clear(); batches++; }
  });

  function stage(asset, row, previous) {
    const pending = get.get(asset);
    if (!pending && count >= MAX_ASSETS) {
      return row ? save.run(...row).changes : erase.run(asset).changes;
    }
    if (row) show.run(...row);
    else show.run(...values({ asset }));
    if (!pending) count++;
    const wasDirty = dirty.has(asset);
    const normalized = get.get(asset);
    if (previous && PRICE_FIELDS.every(field => previous[field] === normalized[field])) {
      if (pending) show.run(...values(pending));
      else { hide.run(asset); count--; }
      return 0;
    }
    dirty.add(asset);
    onRollback(() => {
      if (pending) show.run(...values(pending));
      else { hide.run(asset); count--; }
      if (!wasDirty) dirty.delete(asset);
    });
    if (!queue.get(1)) queue.set(1, true);
    return 1;
  }
  const current = asset => get.get(asset) ?? stored.get(asset);
  return {
    get: current,
    save(row, replace) {
      const [asset,,at] = row, old = current(asset);
      if (old?.at != null && old.at > at && !replace) return 0;
      if (!registered.get(asset)) return save.run(...row).changes; // Keep SQLite's foreign key error.
      return stage(asset, row, old);
    },
    remove(asset) {
      const old = current(asset);
      return old?.at != null ? stage(asset, null, old) : 0;
    },
    clearMarketCap(asset) {
      const old = current(asset);
      if (old?.marketCap != null) return stage(asset, values({ ...old, marketCap: null }), old);
      return 0;
    },
    materialize() {
      if (inTransaction() || !count) return;
      transaction(compact);
      reset();
    },
  };
}
