import { gzipSync, gunzipSync } from 'node:zlib';

const HOUR = 3_600_000;
const PACK_SIZE = 48;
const CACHE_BYTES = 4 * 1024 ** 2;
const byWriter = new WeakMap();

export const candlePacksFor = writer => byWriter.get(writer);

export function candlePacks({ writer, reader, onRollback }) {
  writer.exec(`CREATE TABLE IF NOT EXISTS store_candle_packs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, asset TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    firstTs INTEGER NOT NULL, lastTs INTEGER NOT NULL, data BLOB NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS store_candle_packs_asset ON store_candle_packs(asset,firstTs,lastTs);
  CREATE TABLE IF NOT EXISTS store_candle_pack_floor (
    id INTEGER PRIMARY KEY REFERENCES store_candle_packs(id) ON DELETE CASCADE, cutoff INTEGER NOT NULL
  ) STRICT;`);
  const insert = writer.prepare('INSERT INTO store_candle_packs(asset,firstTs,lastTs,data) VALUES (?,?,?,?)');
  const matcher = db => db.prepare(`SELECT p.id,p.data FROM store_candle_packs p
    LEFT JOIN store_candle_pack_floor f ON f.id=p.id
    WHERE p.asset=?1 AND p.firstTs<=?2 AND p.lastTs>=?2 AND ?2>=coalesce(f.cutoff,0)`);
  const read = matcher(reader), write = matcher(writer);
  const clear = writer.prepare('DELETE FROM store_candle_packs WHERE asset=?');
  const floor = writer.prepare(`INSERT INTO store_candle_pack_floor
    SELECT id,?1 FROM store_candle_packs WHERE firstTs<?1 AND lastTs>=?1
    ON CONFLICT(id) DO UPDATE SET cutoff=excluded.cutoff WHERE cutoff<excluded.cutoff`);
  const expire = writer.prepare('DELETE FROM store_candle_packs WHERE lastTs<?');
  const cache = new Map();
  let used = 0;

  function decoded(id, compressed) {
    let value = cache.get(id);
    if (value) {
      cache.delete(id);
      cache.set(id, value);
      return value;
    }
    const json = gunzipSync(compressed, { maxOutputLength: 8 * 1024 ** 2 }).toString();
    const rows = new Map(JSON.parse(json).map(row => [row[0], row]));
    value = { json, rows, bytes: json.length * 4 };
    if (value.bytes <= CACHE_BYTES) {
      while (used + value.bytes > CACHE_BYTES) {
        const [key, old] = cache.entries().next().value;
        cache.delete(key);
        used -= old.bytes;
      }
      cache.set(id, value);
      used += value.bytes;
    }
    return value;
  }
  function resetCache() { cache.clear(); used = 0; }
  function find(query, asset, ts) {
    for (const { id, data } of query.iterate({ '1': asset, '2': ts })) {
      const row = decoded(id, data).rows.get(ts);
      if (row) return row;
    }
  }
  for (const db of [writer, reader]) db.function('segment_candle_pack', (id, data) => decoded(id, data).json);
  reader.function('segment_packed_hour', (asset, ts) => {
    const row = find(read, asset, ts);
    return row ? JSON.stringify(row) : null;
  });
  const valid = 'c.ts>=coalesce((SELECT cutoff FROM store_candle_pack_floor WHERE id=c.packId),0)';
  const columns = ['ts','open','high','low','close'].map((name, i) => `json_extract(j.value,'$[${i}]') AS ${name}`);
  const rows = `SELECT p.asset,'1h' AS tf,${columns},1 AS samples,
    json_extract(j.value,'$[0]') AS firstTs,0 AS firstId,
    json_extract(j.value,'$[0]')+${HOUR - 1} AS lastTs,0 AS lastId,
    p.id AS packId,p.firstTs AS packFirst,p.lastTs AS packLast
    FROM store_candle_packs p JOIN json_each(segment_candle_pack(p.id,p.data)) j`;
  for (const db of [writer, reader]) db.exec(`CREATE TEMP VIEW candle_pack_rows AS ${rows}`);
  const unshadowed = "NOT EXISTS (SELECT 1 FROM main.candles h WHERE h.asset=c.asset AND h.tf='1h' AND h.ts=c.ts)";
  const count = writer.prepare(`SELECT count(*) AS n FROM candle_pack_rows c WHERE c.asset=? AND ${valid} AND ${unshadowed}`);
  const expired = writer.prepare(`SELECT count(*) AS n FROM candle_pack_rows c
    WHERE c.packFirst<?1 AND c.ts<?1 AND ${valid} AND ${unshadowed}`);

  const packs = {
    valid,
    unshadowed,
    get(asset, ts) {
      const row = find(write, asset, ts);
      if (row) return { asset, tf: '1h', ts, open: row[1], high: row[2], low: row[3], close: row[4],
        samples: 1, firstTs: ts, firstId: 0, lastTs: ts + HOUR - 1, lastId: 0 };
    },
    has(asset, ts) { return !!find(write, asset, ts); },
    append(asset, packed) {
      packed.sort((a, b) => a.ts - b.ts);
      for (let i = 0; i < packed.length; i += PACK_SIZE) {
        const rows = packed.slice(i, i + PACK_SIZE).map(r => [r.ts,r.open,r.high,r.low,r.close]);
        insert.run(asset, rows[0][0], rows.at(-1)[0], gzipSync(JSON.stringify(rows), { level: 1 }));
      }
      onRollback(resetCache);
    },
    remove(asset) {
      const removed = count.get(asset).n;
      if (clear.run(asset).changes) resetCache();
      return removed;
    },
    expire(before) {
      const removed = expired.get({ '1': before }).n;
      floor.run({ '1': before });
      expire.run(before);
      resetCache();
      onRollback(resetCache);
      return removed;
    },
  };
  byWriter.set(writer, packs);
  return packs;
}
