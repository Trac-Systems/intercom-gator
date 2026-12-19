import { gzipSync, gunzipSync } from 'node:zlib';
import { compareDecimal, decimal, integer, page, timeRange } from './values.js';
import { candlePacks } from './candle-packs.js';
import { historicalClose } from './candle-prices.js';
import { candleRepairs } from './candle-repair.js';
import { finishSteps, WRITE_SLICE_MS } from './work-slices.js';
import { PROJECTION_COMPACT_BATCHES, PROJECTION_COMPACT_MS } from './deferred-writes.js';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
const FRAMES = { '1m': MINUTE, '5m': 5 * MINUTE, '1h': 60 * MINUTE, '1d': DAY };
const bucket = (ts, width) => ts - ts % width;
const barKey = ({ asset, tf, ts }) => asset + ':' + tf + ':' + ts;
// A live price book can cover tens of thousands of assets, each with four
// open bars. Leave room for the previous buckets during a wide rebuild.
const MAX_BARS = 393_216;
const MAX_JOURNAL_ROWS = 512;
const CANDLE_FRAME_ROWS = 4096;
const CANDLE_COMPACT_GAP_MS = 15_000;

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
function candleOverlay(reader, packs) {
  const packed = "(CASE WHEN d.tf='1h' THEN segment_packed_hour(d.asset,d.ts) END)";
  const unpack = i => `json_extract(${packed},'$[${i}]')`;
  const imports = { ts: unpack(0), open: unpack(1), high: unpack(2), low: unpack(3), close: unpack(4),
    firstTs: unpack(0), lastTs: unpack(0) + '+' + (FRAMES['1h'] - 1),
    firstId: `CASE WHEN ${packed} IS NOT NULL THEN 0 END`,
    lastId: `CASE WHEN ${packed} IS NOT NULL THEN 0 END`,
    samples: `CASE WHEN ${packed} IS NOT NULL THEN 1 END` };
  const base = name => `coalesce(c.${name},${imports[name]})`;
  const absent = `${base('ts')} IS NULL`;
  const first = `(d.firstTs,d.firstId)<(${base('firstTs')},${base('firstId')})`;
  const last = `(d.lastTs,d.lastId)>(${base('lastTs')},${base('lastId')})`;
  const fields = {
    asset: 'd.asset', tf: 'd.tf', ts: 'd.ts',
    open: `CASE WHEN ${absent} OR ${first} THEN d.open ELSE ${base('open')} END`,
    high: `CASE WHEN ${absent} OR segment_candle_compare(d.high,${base('high')})>0 THEN d.high ELSE ${base('high')} END`,
    low: `CASE WHEN ${absent} OR segment_candle_compare(d.low,${base('low')})<0 THEN d.low ELSE ${base('low')} END`,
    close: `CASE WHEN ${absent} OR ${last} THEN d.close ELSE ${base('close')} END`,
    samples: `d.samples+coalesce(${base('samples')},0)`,
    firstTs: `CASE WHEN ${absent} OR ${first} THEN d.firstTs ELSE ${base('firstTs')} END`,
    firstId: `CASE WHEN ${absent} OR ${first} THEN d.firstId ELSE ${base('firstId')} END`,
    lastTs: `CASE WHEN ${absent} OR ${last} THEN d.lastTs ELSE ${base('lastTs')} END`,
    lastId: `CASE WHEN ${absent} OR ${last} THEN d.lastId ELSE ${base('lastId')} END`,
  };
  const range = table => `${table}.asset=:asset AND ${table}.tf=:tf AND ${table}.ts>=:from AND ${table}.ts<:to`;
  const unmerged = `NOT EXISTS (
      SELECT 1 FROM candle_buffer.deltas d WHERE d.asset=c.asset AND d.tf=c.tf AND d.ts=c.ts
    )`;
  const combine = (columns, ranged, includePacks, asOf = false) => `
    SELECT ${columns.map(name => 'c.' + name)} FROM main.candles c
    WHERE ${ranged ? range('c') + ' AND ' : ''}${asOf ? 'c.firstTs<=:at AND ' : ''}${unmerged}
    UNION ALL SELECT ${columns.map(name => fields[name] + ' AS ' + name)}
    FROM candle_buffer.deltas d LEFT JOIN main.candles c USING(asset,tf,ts)
    ${ranged ? 'WHERE ' + range('d') : ''}${asOf ? ' AND ' + fields.firstTs + '<=:at' : ''}
    ${includePacks ? `UNION ALL SELECT ${columns.map(name => 'c.' + name)} FROM candle_pack_rows c
      WHERE ${ranged ? range('c') + ' AND c.packLast>=:from AND c.packFirst<:to AND ' : ''}
      ${packs.valid} AND ${packs.unshadowed} AND ${unmerged}` : ''}`;
  reader.function('segment_candle_compare', (a, b) => b === null ? 0 : compareDecimal(a, b));
  reader.exec(`PRAGMA query_only=OFF;
    ATTACH DATABASE ':memory:' AS candle_buffer;
    CREATE TABLE candle_buffer.deltas (
      asset TEXT NOT NULL, tf TEXT NOT NULL, ts INTEGER NOT NULL, open TEXT NOT NULL, high TEXT NOT NULL,
      low TEXT NOT NULL, close TEXT NOT NULL, samples INTEGER NOT NULL,
      firstTs INTEGER NOT NULL, firstId INTEGER NOT NULL, lastTs INTEGER NOT NULL, lastId INTEGER NOT NULL,
      PRIMARY KEY(asset,tf,ts)
    ) STRICT, WITHOUT ROWID;
    CREATE TEMP VIEW candles AS ${combine(Object.keys(fields), false, true)};`);
  // Place the range on both ordered inputs so SQLite can merge them by
  // timestamp instead of sorting the union into a temporary B-tree.
  const publicFields = ['asset','tf','ts','open','high','low','close','samples'];
  const order = ' ORDER BY ts LIMIT :limit OFFSET :offset';
  const descending = ' ORDER BY ts DESC LIMIT :limit OFFSET :offset';
  const list = reader.prepare(combine(publicFields, true, false) + order);
  const hourly = reader.prepare(combine(publicFields, true, true) + order);
  const recent = reader.prepare(combine(publicFields, true, false) + descending);
  const hourlyRecent = reader.prepare(combine(publicFields, true, true) + descending);
  const historical = ['ts','firstTs','lastTs','open','close'];
  const nearby = includePacks => {
    const sql = combine(['ts', 'close'], true, includePacks);
    return { before: reader.prepare(sql + ' ORDER BY ts DESC LIMIT 1'), after: reader.prepare(sql + ' ORDER BY ts LIMIT 1') };
  };
  const neighbours = nearby(false), hourlyNeighbours = nearby(true);
  const previous = `coalesce((SELECT ${fields.close} FROM candle_buffer.deltas d
    LEFT JOIN main.candles c USING(asset,tf,ts) WHERE d.asset=:asset AND d.tf=:tf AND d.ts=n.ts-:width),
    (SELECT c.close FROM main.candles c WHERE c.asset=:asset AND c.tf=:tf AND c.ts=n.ts-:width))`;
  const preceding = sql => reader.prepare(`SELECT n.ts, n.lastTs>:at AS opening,
    CASE WHEN n.lastTs<=:at THEN n.close ELSE n.open END AS close, ${previous} AS previous FROM (${sql}) n`);
  const nearest = preceding(combine(historical, true, false, true) + ' ORDER BY ts DESC LIMIT 1');
  const nearestPack = preceding(`SELECT ${historical.map(name => 'c.' + name)}
    FROM candle_pack_rows c WHERE ${range('c')} AND c.ts>:after AND c.firstTs<=:at
    AND c.packLast>=:from AND c.packFirst<:to AND ${packs.valid} AND ${packs.unshadowed} AND ${unmerged}
    ORDER BY c.ts DESC LIMIT 1`);
  const upsert = reader.prepare(`INSERT OR REPLACE INTO candle_buffer.deltas
    VALUES (:asset,:tf,:ts,:open,:high,:low,:close,:samples,:firstTs,:firstId,:lastTs,:lastId)`);
  const pageKeys = reader.prepare(`SELECT asset,tf,ts FROM candle_buffer.deltas
    WHERE (asset,tf,ts)>(?,?,?) ORDER BY asset,tf,ts LIMIT 1024`);
  const assetKeys = reader.prepare('SELECT asset,tf,ts FROM candle_buffer.deltas WHERE asset=?');
  const drop = reader.prepare('DELETE FROM candle_buffer.deltas WHERE asset=? AND tf=? AND ts=?');
  return {
    show: row => upsert.run(row),
    pageKeys, assetKeys,
    hide: row => drop.run(row.asset, row.tf, row.ts),
    list: args => (args.tf === '1h' ? hourly : list).all(args),
    recent: args => (args.tf === '1h' ? hourlyRecent : recent).all(args),
    neighbour(args, before) {
      const queries = args.tf === '1h' ? hourlyNeighbours : neighbours;
      return (before ? queries.before : queries.after).get(args);
    },
    nearest(args) {
      let row = nearest.get(args);
      if (args.tf === '1h' && (!row || row.ts + 1 < args.to)) {
        row = nearestPack.get({ ...args, after: row?.ts ?? -1 }) ?? row;
      }
      return row;
    },
  };
}

function* stagedCandles({ transaction, inTransaction, writer, reader, deferred, onRollback }, packs, saveBar) {
  // Keep active bars in the journal. Sealed bars only reach the B-tree once
  // unless a genuinely late sample changes them.
  writer.exec(`CREATE TABLE IF NOT EXISTS store_candle_batches (
    id INTEGER PRIMARY KEY, clearAsset TEXT, data BLOB,
    tf TEXT, firstBucket INTEGER, lastBucket INTEGER,
    CHECK((clearAsset IS NULL) <> (data IS NULL))
  ) STRICT;`);
  if (!writer.prepare("SELECT 1 FROM pragma_table_info('store_candle_batches') WHERE name='tf'").get()) {
    transaction(() => writer.exec(`ALTER TABLE store_candle_batches ADD COLUMN tf TEXT;
      ALTER TABLE store_candle_batches ADD COLUMN firstBucket INTEGER;
      ALTER TABLE store_candle_batches ADD COLUMN lastBucket INTEGER;`));
  }
  if (!writer.prepare("SELECT 1 FROM pragma_table_info('store_candle_batches') WHERE name='generation'").get()) {
    writer.exec('ALTER TABLE store_candle_batches ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
  }
  writer.exec(`CREATE TABLE IF NOT EXISTS store_candle_checkpoint (
    id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, throughId INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS store_candle_folded (
    asset TEXT NOT NULL, tf TEXT NOT NULL, ts INTEGER NOT NULL, throughId INTEGER NOT NULL,
    PRIMARY KEY(asset,tf,ts)
  ) STRICT, WITHOUT ROWID;`);
  const append = writer.prepare(`INSERT INTO store_candle_batches(clearAsset,data,tf,firstBucket,lastBucket)
    VALUES (?,?,?,?,?)`);
  const clearBatches = writer.prepare('DELETE FROM store_candle_batches');
  const countBatches = writer.prepare('SELECT count(*) AS n FROM store_candle_batches');
  const appendCheckpoint = writer.prepare(`INSERT INTO store_candle_batches(id,clearAsset,data,tf,firstBucket,lastBucket,generation)
    VALUES (?,?,?,?,?,?,?)`);
  const publishCheckpoint = writer.prepare('INSERT OR REPLACE INTO store_candle_checkpoint VALUES (1,?,?)');
  const eraseCheckpoint = writer.prepare('DELETE FROM store_candle_checkpoint');
  const saveFolded = writer.prepare('INSERT OR REPLACE INTO store_candle_folded VALUES (?,?,?,?)');
  const eraseFolded = writer.prepare('DELETE FROM store_candle_folded');
  const retireFolded = writer.prepare(`DELETE FROM store_candle_folded WHERE (asset,tf,ts) IN
    (SELECT asset,tf,ts FROM store_candle_folded ORDER BY asset,tf,ts LIMIT 512)`);
  const retireBatches = writer.prepare(`DELETE FROM store_candle_batches WHERE id IN (SELECT id FROM store_candle_batches
    WHERE (generation=0 AND id<=?) OR (generation<>0 AND generation<>?) ORDER BY id LIMIT 32)`);
  const journalTail = writer.prepare('SELECT max(id) AS id FROM store_candle_batches');
  const countJournal = writer.prepare('SELECT count(*) AS n FROM store_candle_batches WHERE generation=0 AND id>?');
  const ranges = writer.prepare(`SELECT tf,firstBucket,lastBucket FROM store_candle_batches
    WHERE data IS NOT NULL`);
  const clearClosed = writer.prepare('DELETE FROM store_candle_batches WHERE tf=? AND lastBucket<=?');
  const clearResets = writer.prepare(`DELETE FROM store_candle_batches WHERE clearAsset IS NOT NULL
    AND id < coalesce((SELECT min(id) FROM store_candle_batches WHERE data IS NOT NULL),9223372036854775807)`);
  const overlay = candleOverlay(reader, packs);
  const views = new Map();
  let deltas = new Map(), deltaBase = new Map(), draining, frozen, work;
  const folded = new Map();
  const loadFolded = writer.prepare('SELECT asset,tf,ts,throughId FROM store_candle_folded');
  for (const row of loadFolded.iterate()) {
    folded.set(barKey(row), row.throughId);
    if (folded.size % 512 === 0) yield;
  }
  const initial = writer.prepare('SELECT generation,throughId FROM store_candle_checkpoint').get();
  let checkpoint = initial, checkpointing = !!initial || folded.size > 0;
  let lastFrame = Math.max(initial?.throughId ?? 0, journalTail.get().id ?? 0);
  let batches = 0, started = performance.now(), newest = 0, compacted, nextSlice = null;

  function journal(clearAsset, data, tf, first, last, generation = 0) {
    const prior = lastFrame;
    if (checkpointing) appendCheckpoint.run(++lastFrame, clearAsset, data, tf, first, last, generation);
    else lastFrame = Number(append.run(clearAsset, data, tf, first, last).lastInsertRowid);
    onRollback(() => { lastFrame = prior; });
  }

  function remember(key, row) {
    if (!frozen || frozen.has(key)) return;
    frozen.set(key, row);
    onRollback(() => frozen?.delete(key));
  }

  function hide(row) {
    views.delete(barKey(row));
    overlay.hide(row);
  }

  function project(row, tentative, key = barKey(row)) {
    const old = views.get(key);
    remember(key, old);
    if (!old && views.size >= MAX_BARS) throw new RangeError('Candle projection limit reached');
    const priorNewest = newest;
    newest = Math.max(newest, row.lastTs);
    const bar = combined(old, row);
    views.set(key, bar);
    overlay.show(bar);
    if (tentative) onRollback(() => {
      newest = priorNewest;
      if (old) { views.set(key, old); overlay.show(old); }
      else { views.delete(key); overlay.hide(bar); }
    });
  }
  function remove(asset, tentative) {
    const keys = overlay.assetKeys.all(asset);
    for (const fields of keys) {
      const key = barKey(fields), row = views.get(key);
      remember(key, row);
      hide(row);
      if (tentative) onRollback(() => { views.set(key, row); overlay.show(row); });
    }
    return keys.length;
  }

  const loadBatches = reader.prepare(`SELECT id,clearAsset,data FROM store_candle_batches
    WHERE generation=? AND id>? ORDER BY id`);
  function* load(rows) {
    for (const { id, clearAsset, data } of rows) {
      if (clearAsset !== null) remove(clearAsset, false);
      else {
        let n = 0;
        for (const delta of JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 ** 2 }))) {
          const key = barKey(delta);
          if (id > (folded.get(key) ?? 0)) project(delta, false, key);
          if (++n % 512 === 0) yield;
        }
        batches++;
      }
      yield;
    }
  }
  if (checkpoint) yield* load(loadBatches.iterate(checkpoint.generation, 0));
  batches = 0;
  yield* load(loadBatches.iterate(0, checkpoint?.throughId ?? 0));

  function appendBars(rows) {
    for (let i = 0; i < rows.length; i += CANDLE_FRAME_ROWS) {
      const frame = rows.slice(i, i + CANDLE_FRAME_ROWS);
      const { tf, ts } = frame[0];
      let first = ts, last = ts;
      for (const row of frame) {
        first = Math.min(first, row.ts);
        last = Math.max(last, row.ts);
      }
      journal(null, gzipSync(JSON.stringify(frame), { level: 1 }), tf, first, last);
    }
  }
  function appendActive(cutoffs, rows = deltas.values()) {
    const active = new Map();
    for (const row of rows) {
      if (cutoffs && row.ts <= cutoffs[row.tf]) continue;
      const key = row.tf + ':' + row.ts;
      let rows = active.get(key);
      if (!rows) active.set(key, rows = []);
      rows.push(row);
    }
    for (const frame of active.values()) appendBars(frame);
  }
  function clearAll() {
    clearBatches.run();
    eraseCheckpoint.run();
    eraseFolded.run();
    const prior = { checkpoint, checkpointing, lastFrame };
    checkpoint = undefined;
    checkpointing = false;
    lastFrame = 0;
    onRollback(() => ({ checkpoint, checkpointing, lastFrame } = prior));
  }
  function compact(all, crowded = false) {
    const closed = [], imports = new Map();
    let cutoffs = Object.fromEntries(Object.entries(FRAMES).map(([tf, width]) => [tf, newest - MINUTE - width]));
    let more = false, rewrite = crowded;
    if (!all) {
      const periods = ranges.all().sort((a, b) => b.lastBucket - a.lastBucket);
      // An early mixed-timeframe frame also needs a replacement journal.
      rewrite ||= periods.some(({ tf }) => tf === null);
      if (!rewrite) for (const { tf, firstBucket, lastBucket } of periods) {
        // An import can straddle the boundary. Keep that batch and any overlapping
        // contributions until the entire batch is ready, so nothing replays twice.
        if (lastBucket > cutoffs[tf] && firstBucket <= cutoffs[tf]) cutoffs[tf] = firstBucket - 1;
      }
      // Retire one sealed period per ordinary pass. An entire five-minute
      // backlog can otherwise push a legacy WAL through a large checkpoint
      // in the same commit. Include any journal frame that spans the cut.
      let oldest;
      for (const row of views.values()) {
        if (row.ts <= cutoffs[row.tf] && (!oldest || row.ts + FRAMES[row.tf] < oldest.ts + FRAMES[oldest.tf])) {
          oldest = row;
        }
      }
      if (oldest) {
        const { tf, ts } = oldest;
        let end = ts;
        if (!rewrite) {
          const spans = periods.filter(period => period.tf === tf).sort((a, b) => a.firstBucket - b.firstBucket);
          for (const span of spans) {
            if (span.firstBucket > end) break;
            end = Math.max(end, span.lastBucket);
          }
        }
        const sliced = Object.fromEntries(Object.keys(FRAMES).map(frame => [frame, -1]));
        sliced[tf] = Math.min(end, cutoffs[tf]);
        for (const row of views.values()) {
          if (row.ts <= cutoffs[row.tf] && row.ts > sliced[row.tf]) { more = true; break; }
        }
        cutoffs = sliced;
      }
    }
    for (const delta of views.values()) {
      if (!all && delta.ts > cutoffs[delta.tf]) continue;
      if (delta.tf === '1h' && delta.samples === 1 && delta.firstTs === delta.ts &&
          delta.lastTs === delta.ts + FRAMES['1h'] - 1) {
        let bars = imports.get(delta.asset);
        if (!bars) imports.set(delta.asset, bars = []);
        bars.push(delta);
      } else saveBar(delta);
      closed.push(delta);
    }
    for (const [asset, bars] of imports) packs.append(asset, bars);
    if (all) clearAll();
    else if (rewrite) {
      // A high frame count can be repeated samples in a small number of open
      // bars. Keep their merged contributions durable without materializing
      // all of them into the candle B-tree.
      clearAll();
      appendActive(cutoffs, views.values());
    } else {
      for (const [tf, cutoff] of Object.entries(cutoffs)) clearClosed.run(tf, cutoff);
      clearResets.run();
      appendActive(cutoffs);
    }
    return { closed, more };
  }
  function finish({ closed, more }) {
    for (const row of closed) {
      views.delete(barKey(row));
      overlay.hide(row);
    }
    deltas.clear();
    deltaBase.clear();
    batches = 0;
    started = performance.now();
    nextSlice = more ? started + CANDLE_COMPACT_GAP_MS : null;
  }
  const queued = deferred.group('candle samples', () => {
    if (!deltas.size) return;
    const pressure = views.size >= MAX_BARS * 0.75;
    const crowded = countBatches.get().n >= MAX_JOURNAL_ROWS;
    const now = performance.now();
    const due = nextSlice === null ? batches >= PROJECTION_COMPACT_BATCHES || now - started >= PROJECTION_COMPACT_MS
      : now >= nextSlice;
    if (pressure || crowded || due) {
      compacted = compact(pressure, crowded);
    } else appendActive();
    onRollback(() => { compacted = undefined; });
  }, () => {
    if (compacted) { finish(compacted); compacted = undefined; }
    else if (deltas.size) { deltas.clear(); deltaBase.clear(); batches++; }
  }, {
    steps: () => workSteps(),
    beforeSync: () => { if (work) finishSteps(workSteps()); },
  });

  function materialize(maxRows = Infinity) {
    if (inTransaction() || views.size > maxRows || !views.size && !countBatches.get().n || (work && maxRows !== Infinity)) return;
    if (work) finishSteps(workSteps());
    finish(transaction(() => compact(true)));
  }

  function* appendSteps() {
    const rows = draining = deltas, before = deltaBase;
    deltas = new Map();
    deltaBase = new Map();
    try {
      const periods = new Map();
      let n = 0;
      for (const row of rows.values()) {
        const period = row.tf + ':' + row.ts;
        let frame = periods.get(period);
        if (!frame) periods.set(period, frame = []);
        frame.push(row);
        if (++n % 1024 === 0) yield;
      }
      for (const points of periods.values()) {
        for (let i = 0; i < points.length; i += 1024) {
          const frame = points.slice(i, i + 1024).filter(row => rows.get(barKey(row)) === row);
          if (!frame.length) continue;
          transaction(() => appendBars(frame));
          for (const row of frame) rows.delete(barKey(row));
          yield;
        }
      }
    } finally {
      // A failed append leaves its undurable deltas available to retry.
      for (const [key, row] of rows) {
        const newer = deltas.get(key);
        deltas.set(key, newer ? combined(row, newer) : row);
        deltaBase.set(key, before.get(key));
      }
      draining = undefined;
    }
  }

  function* compactSteps(all, crowded) {
    const limit = Object.fromEntries(Object.entries(FRAMES).map(([tf, width]) => [tf, newest - MINUTE - width]));
    let oldest, more = false, n = 0;
    const rewrite = all || crowded;
    if (!all) {
      for (const row of views.values()) {
        if (++n % 1024 === 0) yield;
        if (row.ts > limit[row.tf]) continue;
        if (oldest && (oldest.tf !== row.tf || oldest.ts !== row.ts)) more = true;
        if (!oldest || row.ts + FRAMES[row.tf] < oldest.ts + FRAMES[oldest.tf]) oldest = row;
      }
      if (!oldest && !crowded) return;
    }
    const through = lastFrame = Math.max(lastFrame, journalTail.get().id ?? 0);
    const generation = through + 1;
    checkpointing = true;
    frozen = new Map(deltaBase);
    try {
      let after = ['', '', -1];
      for (;;) {
        const page = overlay.pageKeys.all(...after);
        if (!page.length) break;
        const { asset, tf, ts } = page.at(-1);
        after = [asset, tf, ts];
        let i = 0;
        while (i < page.length) {
          const closed = [], active = [], imports = new Map();
          const deadline = performance.now() + WRITE_SLICE_MS;
          transaction(() => {
            for (; i < page.length; i++) {
              const key = barKey(page[i]), current = views.get(key);
              if (!current) continue;
              const original = frozen.has(key) ? frozen.get(key) : current;
              if (!original) continue;
              if (original === current && (all || (current.tf === oldest?.tf && current.ts <= oldest.ts))) {
                if (current.tf === '1h' && current.samples === 1 && current.firstTs === current.ts &&
                    current.lastTs === current.ts + FRAMES['1h'] - 1) {
                  let bars = imports.get(current.asset);
                  if (!bars) imports.set(current.asset, bars = []);
                  bars.push(current);
                } else saveBar(current);
                // On an interrupted checkpoint, skip this row when replaying the old frames.
                saveFolded.run(current.asset, current.tf, current.ts, through);
                closed.push(current);
              } else if (rewrite) active.push(original);
              if (closed.length >= 256 || performance.now() >= deadline) { i++; break; }
            }
            for (const [asset, bars] of imports) packs.append(asset, bars);
            if (active.length) journal(null, gzipSync(JSON.stringify(active), { level: 1 }), null, null, null, generation);
          });
          for (const row of closed) hide(row);
          yield;
        }
      }
      if (rewrite) {
        transaction(() => publishCheckpoint.run(generation, through));
        checkpoint = { generation, throughId: through };
      }
    } finally { frozen = undefined; }
    if (rewrite) {
      while (transaction(() => retireBatches.run(through, generation).changes)) yield;
      while (transaction(() => retireFolded.run().changes)) yield;
    }
    nextSlice = more ? performance.now() + CANDLE_COMPACT_GAP_MS : null;
  }

  function pressure() { return views.size >= MAX_BARS * 0.75; }
  function crowded() { return countJournal.get(checkpoint?.throughId ?? 0).n >= MAX_JOURNAL_ROWS; }
  function* flushSteps(force) {
    if (deltas.size) { yield* appendSteps(); batches++; }
    const full = pressure(), journalFull = crowded();
    const time = performance.now();
    const due = !force && (nextSlice === null ? batches >= PROJECTION_COMPACT_BATCHES || time - started >= PROJECTION_COMPACT_MS
      : time >= nextSlice);
    if (full || journalFull || due) {
      yield* compactSteps(full, journalFull);
      started = performance.now();
      batches = 0;
    }
    if (!deltas.size) queued.delete(1);
  }
  function* workSteps(force = false) {
    const cursor = work ??= flushSteps(force);
    while (work === cursor) {
      let step;
      try { step = cursor.next(); }
      catch (error) { work = undefined; throw error; }
      if (step.done) { work = undefined; return; }
      yield;
    }
  }

  return {
    record(delta, note) {
      eachFrame(delta, row => {
        const key = barKey(row), old = deltas.get(key);
        if (!old) deltaBase.set(key, views.get(key));
        deltas.set(key, combined(old, row));
        onRollback(() => {
          if (old) deltas.set(key, old);
          else { deltas.delete(key); deltaBase.delete(key); }
        });
        project(row, true);
        note(row);
      });
      if (!queued.get(1)) queued.set(1, true);
    },
    remove(asset) {
      for (const fields of overlay.assetKeys.all(asset)) {
        const key = barKey(fields);
        const row = deltas.get(key), base = deltaBase.get(key), pending = draining?.get(key);
        deltas.delete(key);
        deltaBase.delete(key);
        draining?.delete(key);
        onRollback(() => {
          if (row) { deltas.set(key, row); deltaBase.set(key, base); }
          if (pending) draining.set(key, pending);
        });
      }
      if (remove(asset, true)) journal(asset, null, null, null, null);
    },
    has: row => views.has(barKey(row)),
    journalBars: () => ({ count: views.size, rows: views.values() }),
    list: overlay.list,
    recent: overlay.recent,
    neighbour: overlay.neighbour,
    nearest: overlay.nearest,
    import(row) { project(row, true); },
    persistImports(rows) {
      if (rows.length) appendBars(rows);
    },
    materialize,
    relieve() {
      if (!inTransaction() && !work && (pressure() || crowded())) {
        if (!queued.get(1)) queued.set(1, true);
        deferred.requestFlush();
      }
    },
    *relieveSteps() {
      if (!inTransaction() && (work || pressure() || crowded())) yield* workSteps(true);
    },
  };
}

/** @param {import('./database.js').StoreDatabase} db */
export function* candleAccessors(db, clock) {
  const { transaction, writer, reader, deferred } = db;
  const packs = deferred && candlePacks(db);
  const current = writer.prepare('SELECT * FROM candles WHERE asset=? AND tf=? AND ts=?');
  const save = writer.prepare(`INSERT INTO candles(asset,tf,ts,open,high,low,close,samples,firstTs,firstId,lastTs,lastId)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(asset,tf,ts) DO UPDATE SET open=excluded.open, high=excluded.high,
    low=excluded.low, close=excluded.close, samples=excluded.samples, firstTs=excluded.firstTs,
    firstId=excluded.firstId, lastTs=excluded.lastTs, lastId=excluded.lastId`);
  const removeAsset = writer.prepare('DELETE FROM candles WHERE asset=?');
  function saveBar(delta) {
    const { asset, tf, ts } = delta;
    const old = current.get(asset, tf, ts) ?? (tf === '1h' ? packs?.get(asset, ts) : undefined);
    const bar = combined(old, delta);
    save.run(asset, tf, ts, bar.open, bar.high, bar.low, bar.close, bar.samples,
      bar.firstTs, bar.firstId, bar.lastTs, bar.lastId);
  }
  const staged = deferred && (yield* stagedCandles(db, packs, saveBar));
  const legacyQuery = `SELECT asset,tf,ts,open,high,low,close,samples FROM main.candles
    WHERE asset=:asset AND tf=:tf AND ts>=:from AND ts<:to`;
  const candles = !staged && reader.prepare(legacyQuery + ' ORDER BY ts LIMIT :limit OFFSET :offset');
  const legacyRecent = !staged && reader.prepare(legacyQuery + ' ORDER BY ts DESC LIMIT :limit OFFSET :offset');
  const raw = staged?.list ?? (args => candles.all(args));
  const recent = staged?.recent ?? (args => legacyRecent.all(args));
  const legacyHistory = 'SELECT close FROM main.candles WHERE asset=:asset AND tf=:tf AND ts>=:from AND ts<:to';
  const legacyBefore = !staged && writer.prepare(legacyHistory + ' ORDER BY ts DESC LIMIT 1');
  const legacyAfter = !staged && writer.prepare(legacyHistory + ' ORDER BY ts LIMIT 1');
  const legacyNearest = !staged && writer.prepare(`SELECT n.ts, n.lastTs>:at AS opening,
    CASE WHEN n.lastTs<=:at THEN n.close ELSE n.open END AS close, (SELECT p.close FROM main.candles p
    WHERE p.asset=:asset AND p.tf=:tf AND p.ts=n.ts-:width) AS previous FROM (
      SELECT ts,open,close,lastTs FROM main.candles WHERE asset=:asset AND tf=:tf
      AND ts>=:from AND ts<:to AND firstTs<=:at ORDER BY ts DESC LIMIT 1) n`);
  const neighbour = staged?.neighbour ?? ((args, before) => (before ? legacyBefore : legacyAfter).get(args));
  const nearest = staged?.nearest ?? (args => legacyNearest.get(args));
  const anyHistory = (staged ? reader : writer).prepare(`SELECT 1 FROM main.candles WHERE asset=:asset
    ${staged ? `UNION ALL SELECT 1 FROM candle_buffer.deltas WHERE asset=:asset
      UNION ALL SELECT 1 FROM store_candle_packs WHERE asset=:asset` : ''} LIMIT 1`);
  const nextSeries = reader.prepare(`SELECT asset,tf FROM (
    SELECT * FROM (SELECT asset,tf FROM main.candles WHERE (asset,tf)>(:asset,:tf) ORDER BY asset,tf LIMIT 1)
    ${staged ? `UNION ALL SELECT * FROM (SELECT asset,tf FROM candle_buffer.deltas
      WHERE (asset,tf)>(:asset,:tf) ORDER BY asset,tf LIMIT 1)
    UNION ALL SELECT * FROM (SELECT asset,'1h' AS tf FROM store_candle_packs
      WHERE asset>=:asset AND (asset>:asset OR :tf<'1h') ORDER BY asset LIMIT 1)` : ''}
    ) ORDER BY asset,tf LIMIT 1`);
  const repairs = candleRepairs(db, FRAMES, { raw, recent, nextSeries: (asset, tf) => nextSeries.get({ asset, tf }),
    clock, journalBars: staged?.journalBars });

  // Apply only the new minute contributions. Reapplying a whole minute to its
  // parent would double-count samples, and rebuilding parents would lose history.
  function flush(minutes) {
    for (const delta of minutes.values()) {
      if (staged) staged.record(delta, repairs.note);
      else eachFrame(delta, row => { saveBar(row); repairs.note(row); });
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
      repairs.wake();
      return recorded;
    });
  }

  function writeHourlyCandles(asset, bars, pack) {
    const imported = [], seen = new Set();
    for (const bar of bars) {
      if (!bar.source) continue;
      const ts = integer(bar.ts, 'ts');
      const delta = { asset, tf: '1h', ts, open: decimal(bar.open), high: decimal(bar.high),
        low: decimal(bar.low), close: decimal(bar.close), samples: 1,
        firstTs: ts, firstId: 0, lastTs: ts + FRAMES['1h'] - 1, lastId: 0 };
      if (seen.has(ts) || staged?.has(delta) || current.get(asset, '1h', ts) || packs?.has(asset, ts)) continue;
      if (staged && imported.length >= MAX_BARS) throw new RangeError('Candle projection limit reached');
      if (!staged) saveBar(delta);
      seen.add(ts);
      imported.push(delta);
    }
    if (staged && pack && imported.length >= 16) packs.append(asset, imported);
    else if (staged) {
      for (const row of imported) staged.import(row);
      staged.persistImports(imported);
    }
    for (const row of imported) repairs.note(row);
    repairs.wake();
    return imported.length;
  }

  return {
    recordPrices,
    importHourlyCandles(asset, bars) {
      staged?.relieve();
      const pack = !db.inTransaction();
      return transaction(() => writeHourlyCandles(asset, bars, pack));
    },
    batchImportHourlyCandles(asset, bars) {
      staged?.relieve();
      // Source callers read after the batch commits, so bulk imports can skip
      // the journal without giving up the shared transaction.
      return db.batchWrites(() => writeHourlyCandles(asset, bars, true));
    },
    candleClose({ asset, tf, at, from, to }) {
      const width = FRAMES[tf];
      const row = nearest({ asset, tf, at, from, to, width });
      if (!row) return;
      return historicalClose(row, width, asset, tf, neighbour);
    },
    hasCandles: asset => !!anyHistory.get({ asset }),
    repairCandles: repairs.run,
    stopCandleRepair: repairs.stop,
    flushCandleProjection(maxRows) { staged?.materialize(maxRows); },
    relieveCandleProjection() { if (staged) finishSteps(staged.relieveSteps()); },
    *relieveCandleSteps() { if (staged) yield* staged.relieveSteps(); },
    clearCandles(asset) {
      return transaction(() => {
        staged?.remove(asset);
        repairs.clear(asset);
        const packed = packs?.remove(asset) ?? 0;
        return packed + removeAsset.run(asset).changes;
      });
    },
    candles({ asset, tf = '1m', ...options }) {
      if (!Object.hasOwn(FRAMES, tf)) throw new RangeError('Unknown candle timeframe');
      const [from, to] = timeRange(options), [limit, offset] = page(options);
      return repairs.apply(asset, tf, raw({ asset, tf, from, to, limit, offset }));
    },
  };
}
