import { cleanCandle, wickNeighbourTime } from './candle-prices.js';
import { runSliced } from './work-slices.js';

const PAGE = 256;
const REPAIR_ID = 'store:isolated-candle-prices';
const prices = ['open', 'high', 'low', 'close'];

// Store only the changed bars. Raw contributions remain available when late
// samples change a bar or its neighbours, including across journal compaction.
export function candleRepairs({ writer, reader, transaction, onRollback }, frames, { raw, recent, nextSeries, clock, journalBars }) {
  writer.exec(`CREATE TABLE IF NOT EXISTS store_candle_repairs (
    asset TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    tf TEXT NOT NULL, ts INTEGER NOT NULL,
    rawOpen TEXT NOT NULL, rawHigh TEXT NOT NULL, rawLow TEXT NOT NULL, rawClose TEXT NOT NULL,
    open TEXT NOT NULL, high TEXT NOT NULL, low TEXT NOT NULL, close TEXT NOT NULL,
    PRIMARY KEY(asset,tf,ts)
  ) STRICT, WITHOUT ROWID`);
  const read = reader.prepare(`SELECT * FROM store_candle_repairs
    WHERE asset=? AND tf=? AND ts>=? AND ts<=? ORDER BY ts`);
  const put = writer.prepare(`INSERT INTO store_candle_repairs VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(asset,tf,ts) DO UPDATE SET
      (rawOpen,rawHigh,rawLow,rawClose,open,high,low,close)=
        (excluded.rawOpen,excluded.rawHigh,excluded.rawLow,excluded.rawClose,excluded.open,excluded.high,excluded.low,excluded.close)
      WHERE (rawOpen,rawHigh,rawLow,rawClose,open,high,low,close) IS NOT
        (excluded.rawOpen,excluded.rawHigh,excluded.rawLow,excluded.rawClose,excluded.open,excluded.high,excluded.low,excluded.close)`);
  const remove = writer.prepare('DELETE FROM store_candle_repairs WHERE asset=? AND tf=? AND ts=?');
  const clear = writer.prepare('DELETE FROM store_candle_repairs WHERE asset=?');
  const done = writer.prepare('SELECT appliedAt FROM meta WHERE id=?');
  const mark = writer.prepare(`INSERT INTO meta VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET appliedAt=max(appliedAt,excluded.appliedAt)`);
  let through = done.get(REPAIR_ID)?.appliedAt;
  let startup = through === undefined, recover = !startup && journalBars, stopped = false, running, timer, scheduled;
  const pending = new Map();

  function repairWindow(asset, tf, points, from, to, at, upgrading) {
    const width = frames[tf];
    const stored = upgrading || from >= to ? undefined : new Set(read.all(asset, tf, points[from].ts, points[to - 1].ts).map(row => row.ts));
    const edits = [];
    let scanned = 0, changed = 0;
    for (let i = from; i < to; i++) {
      const bar = points[i];
      if (bar.ts + width > at) break;
      const clean = cleanCandle(points[i - 2], points[i - 1], bar, points[i + 1], points[i + 2], width);
      if (clean || stored?.has(bar.ts)) edits.push([bar, clean]);
      scanned++;
    }
    if (edits.length) transaction(() => {
      for (const [row, clean] of edits) {
        if (clean) changed += put.run(asset, tf, row.ts, row.open, row.high, row.low, row.close, ...clean).changes;
        else remove.run(asset, tf, row.ts);
      }
    });
    return { scanned, changed };
  }

  function* scan(asset, tf, at) {
    let since = 0, carry = [], scanned = 0, changed = 0;
    for (;;) {
      const rows = raw({ asset, tf, from: since, to: at + 1, limit: PAGE, offset: 0 });
      const points = carry.concat(rows);
      const keep = rows.length === PAGE ? 2 : 1;
      const result = repairWindow(asset, tf, points, carry.length ? 2 : 1, points.length - keep, at, true);
      scanned += result.scanned;
      changed += result.changed;
      if (rows.length < PAGE) break;
      carry = points.slice(-4);
      since = rows.at(-1).ts + 1;
      yield;
      if (stopped) break;
    }
    return { scanned, changed };
  }

  function check(asset, tf, ts, at, closed) {
    // A changed candle can affect itself and two neighbours on either side.
    // Read a fixed number of bars even when this timeframe has dense history.
    const distance = 4 * wickNeighbourTime(frames[tf]);
    const before = recent({ asset, tf, from: Math.max(0, ts - distance), to: ts, limit: 4, offset: 0 }).reverse();
    const after = raw({ asset, tf, from: ts, to: Math.min(at + 1, ts + distance + 1), limit: 5, offset: 0 });
    const points = before.concat(after);
    const from = Math.max(1, before.length - 2);
    const to = Math.min(points.length - 1, before.length + (closed ? 3 : 0));
    return repairWindow(asset, tf, points, from, to, at, false);
  }

  function* work() {
    let scanned = 0, changed = 0;
    if (stopped) return { scanned, changed };
    const at = clock();
    if (recover) {
      const { count, rows } = journalBars();
      let n = 0;
      for (const bar of rows) {
        if (bar.ts + frames[bar.tf] > through) note(bar);
        if (++n >= count || stopped) break;
        if (n % PAGE === 0) yield;
      }
      recover = false;
    }
    if (startup) {
      let series = nextSeries('', '');
      while (series && !stopped) {
        const { asset, tf } = series;
        const result = yield* scan(asset, tf, at);
        scanned += result.scanned;
        changed += result.changed;
        if (stopped) break;
        series = nextSeries(asset, tf);
        yield;
      }
      if (!stopped) {
        mark.run(REPAIR_ID, at);
        through = at;
        startup = false;
      }
    }
    let checked = false;
    for (const [key, { tf, ts, due, assets, first }] of pending) {
      if (stopped) break;
      if (ts > at) continue;
      const closed = due <= at;
      checked ||= closed;
      // Check the previous candle once the next has a price. Check it again
      // when that next candle closes and can confirm a sustained move.
      const ready = closed ? assets : first;
      for (const asset of ready) {
        if (stopped) break;
        const result = check(asset, tf, ts, at, closed);
        scanned += result.scanned;
        changed += result.changed;
        ready.delete(asset);
        yield;
      }
      if (!assets.size) pending.delete(key);
    }
    if (!stopped && checked && at > through) {
      mark.run(REPAIR_ID, at);
      through = at;
    }
    return { scanned, changed };
  }

  function schedule(retry = 0) {
    if (stopped || running) return;
    const now = clock();
    let at = startup || recover ? now : Infinity;
    for (const { due, ts, first } of pending.values()) at = Math.min(at, first.size ? ts : due);
    if (!Number.isFinite(at)) return;
    at = Math.max(at, now + retry);
    if (timer && scheduled <= at) return;
    clearTimeout(timer);
    scheduled = at;
    timer = setTimeout(() => {
      timer = undefined;
      run().catch(error => {
        process.emitWarning(error, { code: 'GATOR_CANDLE_REPAIR' });
        schedule(1000);
      });
    }, Math.min(2 ** 31 - 1, Math.max(at - now, 0)));
    timer.unref();
  }

  function run() {
    if (running) return running;
    clearTimeout(timer);
    timer = undefined;
    running = Promise.resolve().then(() => runSliced(work()));
    running.then(() => { running = undefined; schedule(); }, () => { running = undefined; });
    return running;
  }

  let nextDue = Infinity;
  function note({ asset, tf, ts }) {
    const due = ts + frames[tf];
    const key = tf + ':' + ts;
    let group = pending.get(key);
    if (!group) pending.set(key, group = { tf, ts, due, assets: new Set(), first: new Set() });
    if (!group.assets.has(asset)) {
      group.assets.add(asset);
      group.first.add(asset);
      onRollback(() => {
        group.assets.delete(asset);
        group.first.delete(asset);
        if (!group.assets.size) pending.delete(key);
      });
      if (ts < nextDue) nextDue = ts;
    }
  }

  schedule();
  return {
    run, note,
    wake() {
      if (timer && scheduled <= nextDue) return;
      nextDue = Infinity;
      schedule();
    },
    stop() { stopped = true; clearTimeout(timer); },
    clear: asset => clear.run(asset),
    apply(asset, tf, rows) {
      if (!rows.length) return rows;
      const repairs = read.all(asset, tf, rows[0].ts, rows.at(-1).ts);
      if (!repairs.length) return rows;
      const byTime = new Map(repairs.map(row => [row.ts, row]));
      for (const row of rows) {
        const clean = byTime.get(row.ts);
        if (clean && row.open === clean.rawOpen && row.high === clean.rawHigh &&
            row.low === clean.rawLow && row.close === clean.rawClose) {
          for (const field of prices) row[field] = clean[field];
        }
      }
      return rows;
    },
  };
}
