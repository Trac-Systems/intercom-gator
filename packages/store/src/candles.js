import { gzipSync, gunzipSync } from 'node:zlib';
import { compareDecimal, decimal, integer, page, timeRange } from './values.js';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
const FRAMES = { '1m': MINUTE, '5m': 5 * MINUTE, '1h': 60 * MINUTE, '1d': DAY };
const bucket = (ts, width) => ts - ts % width;
const barKey = ({ asset, tf, ts }) => asset + ':' + tf + ':' + ts;
const MAX_BARS = 65_536;

// A stable sample order breaks ties and preserves high/low at full decimal precision.
function mergeBar(bar, delta) {
  if (compareDecimal(delta.high, bar.high) > 0) bar.high = delta.high;
  if (compareDecimal(delta.low, bar.low) < 0) bar.low = delta.low;
  if (delta.firstTs < bar.firstTs || (delta.firstTs === bar.firstTs && delta.firstId < bar.firstId)) {
    bar.firstTs = delta.firstTs;
    bar.firstId = delta.firstId;
    bar.open = delta.open;
  }
  if (delta.lastTs > bar.lastTs || (delta.lastTs === bar.lastTs && delta.lastId > bar.lastId)) {
    bar.lastTs = delta.lastTs;
    bar.lastId = delta.lastId;
    bar.close = delta.close;
  }
  bar.samples += delta.samples;
}

function combined(prior, delta) {
  if (!prior) return delta;
  const bar = { ...prior };
  mergeBar(bar, delta);
  return bar;
}

function eachFrame(delta, visit) {
  for (const [tf, width] of Object.entries(FRAMES)) {
    visit({ ...delta, tf, ts: bucket(delta.firstTs, width) });
  }
}

/** The reader uses an attached, bounded memory table for candle contributions
 * waiting to be applied. Larger reader queries can still spill to disk. */
function candleOverlay(reader) {
  const first = '(d.firstTs,d.firstId)<(c.firstTs,c.firstId)';
  const last = '(d.lastTs,d.lastId)>(c.lastTs,c.lastId)';
  reader.function('segment_candle_compare', (a, b) => b === null ? 0 : compareDecimal(a, b));
  reader.exec(`PRAGMA query_only=OFF;
    ATTACH DATABASE ':memory:' AS candle_buffer;
    CREATE TABLE candle_buffer.deltas (
      asset TEXT NOT NULL, tf TEXT NOT NULL, ts INTEGER NOT NULL, open TEXT NOT NULL, high TEXT NOT NULL,
      low TEXT NOT NULL, close TEXT NOT NULL, samples INTEGER NOT NULL,
      firstTs INTEGER NOT NULL, firstId INTEGER NOT NULL, lastTs INTEGER NOT NULL, lastId INTEGER NOT NULL,
      PRIMARY KEY(asset,tf,ts)
    ) STRICT, WITHOUT ROWID;
    CREATE TEMP VIEW candles AS
    SELECT c.* FROM main.candles c WHERE NOT EXISTS (
      SELECT 1 FROM candle_buffer.deltas d WHERE d.asset=c.asset AND d.tf=c.tf AND d.ts=c.ts
    ) UNION ALL SELECT d.asset,d.tf,d.ts,
      CASE WHEN c.asset IS NULL OR ${first} THEN d.open ELSE c.open END,
      CASE WHEN c.asset IS NULL OR segment_candle_compare(d.high,c.high)>0 THEN d.high ELSE c.high END,
      CASE WHEN c.asset IS NULL OR segment_candle_compare(d.low,c.low)<0 THEN d.low ELSE c.low END,
      CASE WHEN c.asset IS NULL OR ${last} THEN d.close ELSE c.close END,
      d.samples+coalesce(c.samples,0),
      CASE WHEN c.asset IS NULL OR ${first} THEN d.firstTs ELSE c.firstTs END,
      CASE WHEN c.asset IS NULL OR ${first} THEN d.firstId ELSE c.firstId END,
      CASE WHEN c.asset IS NULL OR ${last} THEN d.lastTs ELSE c.lastTs END,
      CASE WHEN c.asset IS NULL OR ${last} THEN d.lastId ELSE c.lastId END
    FROM candle_buffer.deltas d LEFT JOIN main.candles c USING(asset,tf,ts);`);
  const upsert = reader.prepare(`INSERT OR REPLACE INTO candle_buffer.deltas
    VALUES (:asset,:tf,:ts,:open,:high,:low,:close,:samples,:firstTs,:firstId,:lastTs,:lastId)`);
  const drop = reader.prepare('DELETE FROM candle_buffer.deltas WHERE asset=? AND tf=? AND ts=?');
  return {
    show: row => upsert.run(row),
    hide: row => drop.run(row.asset, row.tf, row.ts),
    clear: () => reader.exec('DELETE FROM candle_buffer.deltas'),
  };
}

function stagedCandles({ transaction, inTransaction, writer, reader, deferred, onRollback }, saveBar) {
  // Commit each five-second set of samples as one compressed append. Applying
  // them to all four B-tree views once a minute avoids rewriting the open bars.
  writer.exec(`CREATE TABLE IF NOT EXISTS store_candle_batches (
    id INTEGER PRIMARY KEY, clearAsset TEXT, data BLOB,
    CHECK((clearAsset IS NULL) <> (data IS NULL))
  ) STRICT;`);
  const append = writer.prepare('INSERT INTO store_candle_batches(clearAsset,data) VALUES (?,?)');
  const clearBatches = writer.prepare('DELETE FROM store_candle_batches');
  const overlay = candleOverlay(reader);
  const views = new Map(), deltas = new Map();
  let batches = 0, started = performance.now(), compacted = false;

  function project(row, tentative) {
    const key = barKey(row), old = views.get(key);
    if (!old && views.size >= MAX_BARS) throw new RangeError('Candle projection limit reached');
    const bar = combined(old, row);
    views.set(key, bar);
    overlay.show(bar);
    if (tentative) onRollback(() => {
      if (old) { views.set(key, old); overlay.show(old); }
      else { views.delete(key); overlay.hide(bar); }
    });
  }
  function remove(asset, tentative) {
    for (const [key, row] of views) {
      if (row.asset !== asset) continue;
      views.delete(key);
      overlay.hide(row);
      if (tentative) onRollback(() => { views.set(key, row); overlay.show(row); });
    }
  }

  for (const { clearAsset, data } of reader.prepare('SELECT clearAsset,data FROM store_candle_batches ORDER BY id').iterate()) {
    if (clearAsset !== null) remove(clearAsset, false);
    else {
      for (const delta of JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 ** 2 }))) project(delta, false);
      batches++;
    }
  }

  function compact() {
    for (const delta of views.values()) saveBar(delta);
    clearBatches.run();
  }
  function forget() {
    views.clear();
    deltas.clear();
    overlay.clear();
    batches = 0;
    started = performance.now();
  }
  const queued = deferred.group('candle samples', () => {
    if (!deltas.size) return;
    compacted = batches >= 11 || performance.now() - started >= MINUTE || views.size >= MAX_BARS * 0.75;
    if (compacted) compact();
    else append.run(null, gzipSync(JSON.stringify([...deltas.values()]), { level: 1 }));
    onRollback(() => { compacted = false; });
  }, () => {
    if (compacted) { forget(); compacted = false; }
    else if (deltas.size) { deltas.clear(); batches++; }
  });

  function materialize() {
    if (inTransaction() || !views.size && !batches) return;
    transaction(compact);
    forget();
  }

  return {
    record(delta) {
      eachFrame(delta, row => {
        const key = barKey(row), old = deltas.get(key);
        deltas.set(key, combined(old, row));
        onRollback(() => old ? deltas.set(key, old) : deltas.delete(key));
        project(row, true);
      });
      if (!queued.get(1)) queued.set(1, true);
    },
    remove(asset) {
      let recorded = false;
      for (const [key, row] of deltas) {
        if (row.asset !== asset) continue;
        deltas.delete(key);
        onRollback(() => deltas.set(key, row));
      }
      for (const row of views.values()) if (row.asset === asset) { recorded = true; break; }
      remove(asset, true);
      if (recorded) append.run(asset, null);
    },
    has: row => views.has(barKey(row)),
    import(row) { project(row, true); },
    persistImports(rows) {
      if (rows.length) append.run(null, gzipSync(JSON.stringify(rows), { level: 1 }));
    },
    materialize,
    relieve() { if (views.size >= MAX_BARS * 0.75) materialize(); },
  };
}

/** @param {import('./database.js').StoreDatabase} db */
export function candleAccessors(db) {
  const { transaction, writer, reader, deferred } = db;
  const current = writer.prepare('SELECT * FROM candles WHERE asset=? AND tf=? AND ts=?');
  const save = writer.prepare(`INSERT INTO candles(asset,tf,ts,open,high,low,close,samples,firstTs,firstId,lastTs,lastId)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(asset,tf,ts) DO UPDATE SET open=excluded.open, high=excluded.high,
    low=excluded.low, close=excluded.close, samples=excluded.samples, firstTs=excluded.firstTs,
    firstId=excluded.firstId, lastTs=excluded.lastTs, lastId=excluded.lastId`);
  const removeAsset = writer.prepare('DELETE FROM candles WHERE asset=?');
  function saveBar(delta) {
    const { asset, tf, ts } = delta;
    const bar = combined(current.get(asset, tf, ts), delta);
    save.run(asset, tf, ts, bar.open, bar.high, bar.low, bar.close, bar.samples,
      bar.firstTs, bar.firstId, bar.lastTs, bar.lastId);
  }
  const staged = deferred && stagedCandles(db, saveBar);
  const candles = reader.prepare(`SELECT asset,tf,ts,open,high,low,close,samples FROM candles
    WHERE asset=? AND tf=? AND ts>=? AND ts<? ORDER BY ts LIMIT ? OFFSET ?`);

  // Apply only the new minute contributions. Reapplying a whole minute to its
  // parent would double-count samples, and rebuilding parents would lose history.
  function flush(minutes) {
    for (const delta of minutes.values()) {
      if (staged) staged.record(delta);
      else eachFrame(delta, saveBar);
    }
    minutes.clear();
  }

  /** Asset candles come only from the aggregated USD price. A late sample
   *  can extend high/low but never replaces a newer close. */
  function recordPrices(samples) {
    staged?.relieve();
    return transaction(() => {
      const minutes = new Map();
      let recorded = 0;
      for (const { asset, price, at } of samples) {
        const usd = decimal(price);
        integer(at, 'at');
        const sample = { asset, open: usd, high: usd, low: usd, close: usd, samples: 1,
          firstTs: at, firstId: 0, lastTs: at, lastId: 0 };
        const key = asset + ':' + bucket(at, MINUTE);
        minutes.set(key, combined(minutes.get(key), sample));
        recorded++;
        if (minutes.size >= 1024) flush(minutes);
      }
      flush(minutes);
      return recorded;
    });
  }

  function importHourlyCandles(asset, bars) {
    staged?.relieve();
    return transaction(() => {
      const imported = [];
      for (const bar of bars) {
        if (!bar.source) continue;
        const ts = integer(bar.ts, 'ts');
        const delta = { asset, tf: '1h', ts, open: decimal(bar.open), high: decimal(bar.high),
          low: decimal(bar.low), close: decimal(bar.close), samples: 1,
          firstTs: ts, firstId: 0, lastTs: ts + FRAMES['1h'] - 1, lastId: 0 };
        if (staged?.has(delta) || current.get(asset, '1h', ts)) continue;
        if (staged) staged.import(delta);
        else saveBar(delta);
        imported.push(delta);
      }
      staged?.persistImports(imported);
      return imported.length;
    });
  }

  return {
    recordPrices,
    importHourlyCandles,
    flushCandleProjection() { staged?.materialize(); },
    relieveCandleProjection() { staged?.relieve(); },
    clearCandles(asset) {
      return transaction(() => {
        staged?.remove(asset);
        return removeAsset.run(asset).changes;
      });
    },
    candles({ asset, tf = '1m', ...options }) {
      if (!Object.hasOwn(FRAMES, tf)) throw new RangeError('Unknown candle timeframe');
      return candles.all(asset, tf, ...timeRange(options), ...page(options));
    },
  };
}
