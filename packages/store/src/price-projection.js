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

function decodeValue(value, i) {
  return TYPES[i] === 'REAL' && typeof value === 'string' ? Number(value) : value;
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

export function* priceProjection({ writer, reader, deferred, onRollback, transaction, inTransaction }, save, erase) {
  writer.exec(`CREATE TABLE IF NOT EXISTS store_price_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS store_price_packs (
    bucket INTEGER NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(bucket, part)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS store_price_cursors (
    bucket INTEGER PRIMARY KEY, throughId INTEGER NOT NULL
  ) STRICT;`);
  const schema = `${PRICE_FIELDS.map((name, i) => name + ' ' + TYPES[i]).join(',')},
    priceReal REAL GENERATED ALWAYS AS (CAST(price AS REAL)) STORED,
    bucket INTEGER NOT NULL, PRIMARY KEY(asset)`;
  let published = false;
  reader.function('segment_book_prices', { deterministic: true }, () => Number(published));
  const columns = `d.asset,d.price,d.priceReal,d.at,d.change1h,d.change24h,d.change7d,d.volume24h,d.marketCap,
    d.fdv,d.trust,d.agents,d.exchanges,d.trending,d.floor,d.floorCurrency`;
  const inBook = alias => `segment_book_prices() AND EXISTS (SELECT 1 FROM book_prices b WHERE b.asset=${alias}.asset)`;
  reader.exec(`PRAGMA query_only=OFF;
  ATTACH DATABASE ':memory:' AS price_buffer;
  CREATE TABLE price_buffer.price_deltas (${schema}) STRICT, WITHOUT ROWID;
  CREATE TABLE price_buffer.book_prices (${schema}) STRICT, WITHOUT ROWID;
  CREATE INDEX price_buffer.price_deltas_bucket ON price_deltas(bucket);
  CREATE INDEX price_buffer.price_deltas_by_time ON price_deltas(at,asset);
  CREATE INDEX price_buffer.book_prices_by_time ON book_prices(at,asset);
  CREATE TEMP VIEW prices AS
  SELECT p.* FROM main.prices p WHERE NOT (${inBook('p')})
    AND NOT EXISTS (SELECT 1 FROM price_deltas d WHERE d.asset=p.asset)
  UNION ALL SELECT ${columns} FROM price_deltas d JOIN main.assets a ON a.id=d.asset
    WHERE d.at IS NOT NULL AND NOT (${inBook('d')})
  UNION ALL SELECT ${columns} FROM book_prices d JOIN main.assets a ON a.id=d.asset
    WHERE segment_book_prices() AND d.at IS NOT NULL;`);
  const placeholders = PRICE_FIELDS.map(() => '?').join(',');
  const insert = table => reader.prepare(`INSERT OR REPLACE INTO ${table} (${PRICE_FIELDS},bucket) VALUES (${placeholders},?)`);
  const overlay = insert('price_deltas'), bookOverlay = insert('book_prices');
  const show = (row, bucket = bucketOf(row[0], row[2])) => overlay.run(...row, bucket);
  const get = reader.prepare(`SELECT ${PRICE_FIELDS},bucket FROM price_deltas WHERE asset=?`);
  const bookGet = reader.prepare(`SELECT ${PRICE_FIELDS} FROM book_prices WHERE asset=?`);
  const hide = reader.prepare('DELETE FROM price_deltas WHERE asset=?');
  const hideBook = reader.prepare('DELETE FROM book_prices WHERE asset=?');
  const stored = writer.prepare(`SELECT ${PRICE_FIELDS} FROM prices WHERE asset=?`);
  const hasLegacy = writer.prepare('SELECT 1 FROM prices WHERE asset=?');
  const registered = writer.prepare('SELECT 1 FROM assets WHERE id=?');
  const append = writer.prepare('INSERT INTO store_price_batches(id,data) VALUES (?,?)');
  const clearFrames = writer.prepare(`DELETE FROM store_price_batches WHERE id IN
    (SELECT id FROM store_price_batches WHERE id<=? ORDER BY id LIMIT 128)`);
  const saveCursor = writer.prepare('INSERT OR REPLACE INTO store_price_cursors VALUES (?,?)');
  const clearCursors = writer.prepare('DELETE FROM store_price_cursors');
  const cursors = new Map(writer.prepare('SELECT * FROM store_price_cursors').all().map(row => [row.bucket, row.throughId]));
  let lastFrame = Math.max(0, writer.prepare('SELECT max(id) AS id FROM store_price_batches').get().id ?? 0, ...cursors.values());
  function journal(rows) {
    const id = lastFrame + 1;
    append.run(id, pack(rows));
    const previous = lastFrame;
    lastFrame = id;
    onRollback(() => { lastFrame = previous; });
  }
  const clearBatches = writer.prepare('DELETE FROM store_price_batches');
  const savePack = writer.prepare('INSERT INTO store_price_packs(bucket,part,data) VALUES (?,?,?)');
  const clearPack = writer.prepare('DELETE FROM store_price_packs WHERE bucket=?');
  const durableRows = reader.prepare(`SELECT ${PRICE_FIELDS},bucket FROM price_deltas WHERE bucket IN (?,?) ORDER BY asset`);
  const packedRows = reader.prepare(`SELECT ${PRICE_FIELDS} FROM price_deltas WHERE bucket=? ORDER BY asset`);
  const dataVersion = writer.prepare('PRAGMA main.data_version');
  let version = dataVersion.get().data_version, adjustment = 0;
  const dirty = new Map(), journalBuckets = new Set();
  let count = 0, journalRows = 0, started = performance.now(), discarded;

  const unpack = data => JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 }));
  // Bind the unpacked doubles in bulk. SQLite JSON number conversion can
  // round some values differently from the JavaScript decoder used to write
  // and replay earlier packs.
  const packInserts = new Map();
  const packRow = '(' + placeholders + ',?)';
  const loadPacks = writer.prepare('SELECT bucket,data FROM store_price_packs ORDER BY bucket,part');
  for (const { bucket, data } of loadPacks.iterate()) {
    const rows = unpack(data);
    let offset = 0;
    for (let size = FRAME_ROWS; offset < rows.length; size /= 2) {
      while (rows.length - offset >= size) {
        let insert = packInserts.get(size);
        if (!insert) {
          insert = reader.prepare(`INSERT OR REPLACE INTO price_deltas (${PRICE_FIELDS},bucket)
            VALUES ${Array(size).fill(packRow).join(',')}`);
          packInserts.set(size, insert);
        }
        const values = new Array(size * (PRICE_FIELDS.length + 1));
        let next = 0;
        for (const end = offset + size; offset < end; offset++) {
          const row = rows[offset];
          for (let i = 0; i < PRICE_FIELDS.length; i++) values[next++] = decodeValue(row[i], i);
          values[next++] = bucket;
        }
        count += insert.run(...values).changes;
        yield;
      }
    }
  }

  function touch(buckets, before, after) {
    if (before !== undefined) buckets.add(before);
    buckets.add(after);
  }
  const loadBatches = writer.prepare('SELECT id,data FROM store_price_batches ORDER BY id');
  for (const { id, data } of loadBatches.iterate()) {
    let n = 0;
    for (const row of unpack(data)) {
      if (++n % FRAME_ROWS === 0) yield;
      const bucket = bucketOf(row[0], row[2]);
      if (id <= (cursors.get(bucket % BUCKETS) ?? 0)) continue;
      const previous = get.get(row[0]);
      if (!previous) count++;
      show(row.map(decodeValue), bucket);
      touch(journalBuckets, previous?.bucket, bucket);
      journalRows++;
    }
    yield;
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
    clearCursors.run();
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
        journal(rows);
      }
    }
  }, () => {
    if (discarded) { reset(discarded); discarded = undefined; }
    else {
      for (const { before, after } of dirty.values()) touch(journalBuckets, before, after);
      journalRows += dirty.size;
      dirty.clear();
    }
  }, { steps: flushSteps });

  function* flushSteps() {
    // Flush the current changes first. New writes during compaction retain the
    // previous, durable buffer row so they cannot leak into its checkpoint.
    let remaining = dirty.size;
    while (remaining > 0 && dirty.size) {
      const assets = [];
      for (const asset of dirty.keys()) {
        assets.push(asset);
        if (assets.length >= Math.min(FRAME_ROWS, remaining)) break;
      }
      transaction(() => journal(assets.map(asset => encode(values(get.get(asset))))));
      for (const asset of assets) {
        const { before, after } = dirty.get(asset);
        touch(journalBuckets, before, after);
        dirty.delete(asset);
      }
      journalRows += assets.length;
      remaining -= assets.length;
      yield;
    }
    if (!dirty.size) queue.delete(1);
    if (journalRows < MAX_JOURNAL_ROWS && performance.now() - started < PROJECTION_COMPACT_MS) return;

    const through = lastFrame;
    const buckets = new Set([...journalBuckets].map(bucket => bucket % BUCKETS));
    for (const bucket of buckets) {
      const removed = transaction(() => {
        const retired = [], frames = new Map();
        clearPack.run(bucket);
        clearPack.run(bucket + BUCKETS);
        for (const present of durableRows.iterate(bucket, bucket + BUCKETS)) {
          const change = dirty.get(present.asset);
          const row = change ? change.previous : present;
          if (!row) continue;
          if (row.at === null && !hasLegacy.get(row.asset)) {
            if (!change) retired.push(row.asset);
            continue;
          }
          let state = frames.get(row.bucket);
          if (!state) frames.set(row.bucket, state = { rows: [], part: 0 });
          state.rows.push(encode(values(row)));
          if (state.rows.length === FRAME_ROWS) {
            savePack.run(row.bucket, state.part++, pack(state.rows));
            state.rows = [];
          }
        }
        for (const [side, { rows, part }] of frames) if (rows.length) savePack.run(side, part, pack(rows));
        saveCursor.run(bucket, through);
        return retired;
      });
      for (const asset of removed) hide.run(asset);
      count -= removed.length;
      yield;
    }
    while (transaction(() => clearFrames.run(through).changes)) yield;
    transaction(() => clearCursors.run());
    journalBuckets.clear();
    journalRows = 0;
    started = performance.now();
  }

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
    dirty.set(asset, { before: prior ? prior.before : pending?.bucket, after: bucket, previous: prior ? prior.previous : pending });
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
    get(asset) {
      const row = published && bookGet.get(asset);
      return row || current(asset);
    },
    registered: asset => !!registered.get(asset),
    prepareBookPrice(asset, row) {
      bookOverlay.run(...(row ?? values({ asset })), bucketOf(asset, row?.[2] ?? null));
    },
    removeBookPrice(asset) { hideBook.run(asset); },
    publishBook(value) { published = value; adjustment = undefined; },
    countWithAdjustment(read) {
      if (inTransaction() || published) return read(null);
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
      if (inTransaction() || deferred.flushing || (!dirty.size && !journalRows)) return;
      reset(transaction(() => compact(touchedBuckets())));
    },
  };
}
