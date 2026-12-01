import { gzipSync, gunzipSync } from 'node:zlib';

const SHARDS = 16;
const CACHED_BYTES = 8 * 1024 ** 2;

function shard(market) {
  let hash = 2166136261;
  for (let i = 0; i < market.length; i++) hash = Math.imul(hash ^ market.charCodeAt(i), 16777619);
  return (hash >>> 24) % SHARDS;
}

export function comparisonPacks({ writer, onRollback }, protect) {
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_evidence_packs (
    id INTEGER PRIMARY KEY, shard INTEGER NOT NULL, firstTs INTEGER NOT NULL,
    lastTs INTEGER NOT NULL, data BLOB NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS engine_evidence_packs_shard ON engine_evidence_packs(shard,lastTs);
  CREATE INDEX IF NOT EXISTS engine_evidence_packs_expiry ON engine_evidence_packs(lastTs);
  CREATE TABLE IF NOT EXISTS engine_evidence_floor (cutoff INTEGER PRIMARY KEY) STRICT;`);
  const append = writer.prepare('INSERT INTO engine_evidence_packs(shard,firstTs,lastTs,data) VALUES (?,?,?,?)');
  const candidates = writer.prepare(`SELECT id,data FROM engine_evidence_packs WHERE shard=? AND lastTs>=? AND firstTs<=?`);
  const expired = writer.prepare('SELECT id,data FROM engine_evidence_packs WHERE lastTs<? LIMIT 1');
  const drop = writer.prepare('DELETE FROM engine_evidence_packs WHERE id=?');
  const saveFloor = writer.prepare('INSERT INTO engine_evidence_floor VALUES (?)');
  const clearFloor = writer.prepare('DELETE FROM engine_evidence_floor');
  let cutoff = writer.prepare('SELECT cutoff FROM engine_evidence_floor').get()?.cutoff ?? 0;
  const cache = new Map();
  let cacheBytes = 0;

  function decode(id, data) {
    const old = cache.get(id);
    if (old) {
      cache.delete(id);
      cache.set(id, old);
      return old;
    }
    const text = gunzipSync(data, { maxOutputLength: 32 * 1024 ** 2 }).toString();
    const frame = { bytes: text.length * 4, checks: new Map(), spots: new Map() };
    for (const [kind, rows] of Object.entries(JSON.parse(text))) {
      for (const row of rows) {
        let list = frame[kind].get(row.market);
        if (!list) frame[kind].set(row.market, list = []);
        list.push(row);
      }
    }
    if (frame.bytes <= CACHED_BYTES) {
      while (cacheBytes + frame.bytes > CACHED_BYTES) {
        const [key, oldest] = cache.entries().next().value;
        cacheBytes -= oldest.bytes;
        cache.delete(key);
      }
      cache.set(id, frame);
      cacheBytes += frame.bytes;
    }
    return frame;
  }

  return {
    append(checks, spots) {
      const groups = new Map();
      for (const [kind, rows] of [['checks', checks], ['spots', spots]]) {
        for (const row of rows) {
          const index = shard(row.market), key = index + ':' + Math.floor(row.srcTs / 60_000);
          let group = groups.get(key);
          if (!group) groups.set(key, group = {
            index, firstTs: row.srcTs, lastTs: row.srcTs, checks: [], spots: [],
          });
          group.firstTs = Math.min(group.firstTs, row.srcTs);
          group.lastTs = Math.max(group.lastTs, row.srcTs);
          group[kind].push(row);
        }
      }
      for (const { index, firstTs, lastTs, checks, spots } of groups.values()) {
        append.run(index, firstTs, lastTs, gzipSync(JSON.stringify({ checks, spots }), { level: 1 }));
      }
    },
    *scan(kind, market, from, to) {
      for (const { id, data } of candidates.iterate(shard(market), from, to)) {
        for (const row of decode(id, data)[kind].get(market) ?? []) {
          if (row.srcTs >= from && row.srcTs <= to && (row.srcTs >= cutoff || protect[kind](row))) yield row;
        }
      }
    },
    *expire(before, preserve) {
      if (before > cutoff) {
        const prior = cutoff;
        clearFloor.run();
        saveFloor.run(before);
        cutoff = before;
        onRollback(() => { cutoff = prior; });
      }
      yield;
      let pack;
      while ((pack = expired.get(before))) {
        const { id, data } = pack;
        const frame = decode(id, data);
        for (const kind of ['checks', 'spots']) {
          for (const rows of frame[kind].values()) {
            for (const row of rows) if (protect[kind](row)) preserve[kind](row);
          }
        }
        drop.run(id);
        const cached = cache.get(id);
        if (cached) { cacheBytes -= cached.bytes; cache.delete(id); }
        yield;
      }
    },
  };
}
