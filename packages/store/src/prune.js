import { COMPARISON_GRACE_MS, comparisonHistory } from './comparison-history.js';
import { archiveWriter } from './observation-archive.js';
import { DAY, MINUTE } from './candles.js';
import { candlePacksFor } from './candle-packs.js';
import { boundedCandleDelete, CANDLE_PRUNE_ROWS, candleRetention } from './candle-retention.js';
import { MARKET_POLICY } from './markets.js';
import { limitsFor } from './profile.js';
import { pruneByKey, pruneSlices } from './prune-slices.js';
import { integer } from './values.js';

// fitBudget is also called directly by harnesses enforcing a lower local cap.
const evictors = new WeakMap();

function registerEvictor(writer, fn) {
  if (typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction') throw new TypeError('Expected a synchronous evictor');
  let hooks = evictors.get(writer);
  if (!hooks) evictors.set(writer, hooks = new Set());
  hooks.add(fn);
  return () => hooks.delete(fn);
}

const lifetime = [['1m', DAY, MINUTE], ['5m', 7 * DAY, 5 * MINUTE], ['1h', 90 * DAY, 60 * MINUTE]];

function liveBytes(db) {
  const { bytes } = db.prepare(`SELECT (page_count - freelist_count) * page_size AS bytes
    FROM pragma_page_count, pragma_freelist_count, pragma_page_size`).get();
  return bytes;
}

export const RAW_AGE = 2 * 60 * MINUTE;
const BATCH = 2048;
const PRESSURE_BATCH = 256;
const LEGACY_ROWS_PER_PASS = 16;
const RAW_SCAN_ROWS = 128;
const COMPARISON_PACKS_PER_PASS = 4;
const VACUUM_PAGES = 1024;
const POST_ROWS_PER_BATCH = 256;
const PROJECTION_ROWS_PER_PRUNE = 512;
const VACUUM_RESERVE_BYTES = 64 * 1024 ** 2;
// Leave room for the next sampling/maintenance interval below the 3 GB raw evidence target (300 MB until v0.1.3; the
// v0.1.4 storage raise scaled every bound tenfold). This limit applies exclusively to dispensable raw evidence; the
// profile ceiling and the app's free-disk bound still cap the whole database.
const RAW_WATERMARK = 2_850_000_000;
// The steady target, like the watermark, only shortens raw evidence. Package caches and candle history are evicted
// only above the profile ceiling (the user's storage cap): a few MiB of logos or posts can never bring a large
// database under the steady target, and chasing that target emptied them completely on every pass (v0.1.0).
const STEADY_BYTES = 2_950_000_000;
const rawStatements = new WeakMap();

function rawQueries(db) {
  if (rawStatements.has(db)) return rawStatements.get(db);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name));
  const references = [['engine_latest','obsId'], ['engine_checks','obsId'], ['engine_spot_checks','localId']]
    .filter(([name]) => tables.has(name));
  const guards = refs => refs.map(([name,key]) => `AND NOT EXISTS (SELECT 1 FROM ${name} WHERE ${key}=o.id)`).join(' ');
  const candidates = db.prepare(`SELECT o.id,coalesce(o.lastTs,o.srcTs) AS until FROM obs o
    WHERE o.srcTs<:before AND coalesce(o.lastTs,o.srcTs)<:before ${guards(references)} ORDER BY o.srcTs LIMIT :limit`);
  const erase = db.prepare('DELETE FROM obs WHERE id=?');
  const floor = db.prepare('UPDATE store_retention SET obsFrom=:cutoff WHERE obsFrom<:cutoff');
  const tails = db.prepare(`SELECT o.id,o.lastTs AS until FROM obs o WHERE o.lastTs<? AND o.ordinal>0
    ${guards(references.filter(([name]) => name !== 'engine_latest'))} ORDER BY o.srcTs LIMIT ?`);
  const scan = (until, condition) => db.prepare(`SELECT o.id,o.srcTs,${until} AS until,(${condition}) AS eligible
    FROM obs o WHERE o.srcTs<:before AND (o.srcTs,o.id)>(:afterTs,:afterId)
    ORDER BY o.srcTs,o.id LIMIT ${RAW_SCAN_ROWS}`);
  const until = 'coalesce(o.lastTs,o.srcTs)';
  const unreferencedPage = scan(until, `${until}<:before ${guards(references)}`);
  const tailPage = scan('o.lastTs', `o.lastTs<:tailBefore AND o.ordinal>0
    ${guards(references.filter(([name]) => name !== 'engine_latest'))}`);
  const cut = db.prepare('UPDATE obs SET srcTs=lastTs,lastTs=NULL,ticks=NULL,ordinal=0 WHERE id=?');
  const unlink = db.prepare('DELETE FROM store_obs_slice WHERE obsId=?');
  const dequeue = db.prepare('DELETE FROM store_obs_pending WHERE obsId=?');
  const queries = { candidates, erase, floor, tails, cut, unlink, dequeue, unreferencedPage, tailPage };
  rawStatements.set(db, queries);
  return queries;
}

function reclaimRawBatch(db, before, after, { preserveFrom, tailBefore } = {}) {
  const q = rawQueries(db), trimming = tailBefore !== undefined;
  const cursor = { before, afterTs: after?.srcTs ?? -1, afterId: after?.id ?? 0 };
  const page = trimming ? q.tailPage.all({ ...cursor, tailBefore }) : q.unreferencedPage.all(cursor);
  const selected = page.filter(row => row.eligible).slice(0, LEGACY_ROWS_PER_PASS);
  if (preserveFrom !== undefined) comparisonHistory(db).preserve(selected, preserveFrom);
  for (const { id } of selected) {
    if (trimming) {
      q.unlink.run(id);
      q.dequeue.run(id);
      q.cut.run(id);
    } else q.erase.run(id);
  }
  const next = selected.length === LEGACY_ROWS_PER_PASS ? selected.at(-1)
    : page.length === RAW_SCAN_ROWS ? page.at(-1) : null;
  return { removed: trimming ? 0 : selected.length, next };
}

function removeRaw(db, before, limit, preserveFrom) {
  const { candidates, erase } = rawQueries(db);
  const rows = candidates.all({ before, limit });
  if (preserveFrom !== undefined) comparisonHistory(db).preserve(rows, preserveFrom);
  for (const { id } of rows) erase.run(id);
  return rows.length;
}

// Once wholly unreferenced spans are exhausted, a latest pointer still needs its current
// receipt. Its unchecked tail can make room without changing the row ID, price or freshness.
function relieveRaw(db, target, now, limit) {
  const cutoff = Math.max(0, now - RAW_AGE - COMPARISON_GRACE_MS);
  const removed = removeRaw(db, now + 1, limit, cutoff);
  let count = removed;
  const q = rawQueries(db);
  if (count < limit && liveBytes(db) > target) {
    const tails = q.tails.all(now - 30_000, limit - count);
    comparisonHistory(db).preserve(tails, cutoff);
    for (const { id } of tails) {
      q.unlink.run(id);
      q.dequeue.run(id);
      q.cut.run(id);
      count++;
    }
  }
  return { removed, worked: count, full: count === limit };
}

function expireObservations(db, now, limit, comparisonLimit) {
  const cutoff = Math.max(0, now - RAW_AGE);
  rawQueries(db).floor.run({ cutoff });
  const before = Math.max(0, cutoff - COMPARISON_GRACE_MS);
  comparisonHistory(db).expire(before, comparisonLimit);
  return removeRaw(db, before, limit);
}

// Protect both visibility and its one-hour freshness limit at the time of pruning.
const liveAssets = segmented => segmented
  ? "SELECT s.asset FROM store_market_list s WHERE s.visibility='live' AND segment_price_at(s.asset)>=?"
  : `SELECT p.asset FROM prices p JOIN store_market_list s ON s.asset=p.asset
      WHERE s.visibility='live' AND p.at>=?`;

/**
 * Each call releases at most one batch of raw quotes. Other eviction tiers wait until raw is exhausted and run only
 * above `tierBytes` (default `targetBytes`): callers pass the profile ceiling there when `targetBytes` is a lower
 * steady target meant for raw evidence alone.
 */
export function fitBudget(db, targetBytes, now, limit = PRESSURE_BATCH, tierBytes = targetBytes) {
  let bytes = liveBytes(db), obs = 0, candles = 0;
  if (bytes > targetBytes) {
    const batch = relieveRaw(db, targetBytes, now, limit);
    obs = batch.removed;
    bytes = liveBytes(db);
    const archive = archiveWriter(db);
    if (!batch.full && bytes > targetBytes && archive.hasSparse()) {
      archive.pack(true);
      bytes = liveBytes(db);
    }
    if (bytes > targetBytes && (batch.full || archive.hasSparse())) {
      return { obs, candles, liveBytes: bytes, overBudgetBytes: bytes - targetBytes, moreRaw: true };
    }
  }
  const tierTarget = Math.max(targetBytes, tierBytes);
  for (const evict of evictors.get(db) ?? []) {
    while (bytes > tierTarget) {
      const removed = evict(db, { now, targetBytes: tierTarget, liveBytes: bytes });
      if (!Number.isSafeInteger(removed) || removed < 0) throw new TypeError('Expected number of evicted rows');
      if (!removed) break;
      bytes = liveBytes(db);
    }
  }
  if (bytes > tierTarget) {
    const packs = candlePacksFor(db);
    const candidates = db.prepare(`SELECT id FROM assets a
      WHERE NOT EXISTS (SELECT 1 FROM watchlist WHERE asset=a.id)
      AND NOT EXISTS (SELECT 1 FROM portfolio WHERE asset=a.id)
      AND a.id NOT IN (${liveAssets(!!packs)})
      AND (EXISTS (SELECT 1 FROM candles WHERE asset=a.id)
        ${packs ? 'OR EXISTS (SELECT 1 FROM store_candle_packs WHERE asset=a.id)' : ''})
      ORDER BY a.views, a.rank DESC NULLS FIRST, a.id DESC`).all(now - MARKET_POLICY.maxPriceAge);
    const evict = packs ? boundedCandleDelete(db) : db.prepare('DELETE FROM candles WHERE asset=?');
    let remaining = CANDLE_PRUNE_ROWS;
    for (const { id } of candidates) {
      candles += packs?.remove(id) ?? 0;
      const removed = packs ? evict.run(id, remaining).changes : evict.run(id).changes;
      candles += removed;
      remaining -= removed;
      bytes = liveBytes(db);
      if (bytes <= tierTarget || packs && remaining === 0) break;
    }
  }
  return { obs, candles, liveBytes: bytes, overBudgetBytes: Math.max(0, bytes - targetBytes) };
}

/** @param {import('./database.js').StoreDatabase} db */
export function pruneAccessors({ writer, transaction, profile: defaultProfile, close, evidence, deferred,
  flushAssetRanks, flushCandleProjection, flushMarketProjection, getAsset }) {
  const hooks = new Set();
  const archive = archiveWriter(writer);
  const packs = candlePacksFor(writer);
  // The (asset,tf,ts) primary key can expire each asset's time range directly. A second
  // time index would also store the full asset ID alongside every candle at every resolution.
  const expire = writer.prepare('DELETE FROM candles WHERE asset IN (SELECT id FROM assets) AND tf=? AND ts<?');
  const rank = evidence ? 'segment_asset_rank(id,rank)' : 'rank';
  const highestRanked = `SELECT id FROM assets ORDER BY views DESC, ${rank} NULLS LAST, id LIMIT ?`;
  const kept = `WITH kept(asset) AS (SELECT id FROM (${highestRanked})
    UNION SELECT asset FROM watchlist UNION SELECT asset FROM portfolio UNION ${liveAssets(!!evidence)})`;
  const cap = writer.prepare(kept + ' DELETE FROM candles WHERE asset NOT IN (SELECT asset FROM kept)');
  const pinned = evidence && writer.prepare(`SELECT 1 FROM watchlist WHERE asset=:asset
    UNION ALL SELECT 1 FROM portfolio WHERE asset=:asset LIMIT 1`);
  const protectedAt = (asset, now) => !!pinned.get({ asset }) || getAsset(asset, now)?.visibility === 'live';
  const retainedCandles = evidence && candleRetention({ writer, transaction, lifetime, highestRanked, protectedAsset: protectedAt });
  const hasPosts = writer.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='posts'");
  const maintenance = evidence && pruneSlices();

  let nextRawPass = null, nextLegacySlice = null, rawExpiryCursor, continuation, backlog = false;
  let ceiling = limitsFor(defaultProfile).storeBudgetMB * 1024 ** 2;
  const space = writer.prepare(`SELECT page_count AS pages,freelist_count AS free,page_size AS size
    FROM pragma_page_count,pragma_freelist_count,pragma_page_size`);
  const hasPageStats = writer.prepare('PRAGMA module_list').all().some(row => row.name === 'dbstat');
  // Let bounded row eviction shrink old indexes before releasing their B-trees. Dropping a
  // populated legacy index during startup can otherwise touch hundreds of MiB in one commit.
  const obsolete = writer.prepare(`SELECT name FROM sqlite_schema WHERE type='index'
    AND name IN ('obs_market_time','engine_pending_usd')`);
  const smallIndex = hasPageStats && writer.prepare(`SELECT count(*) AS pages,coalesce(sum(pgsize),0) AS bytes FROM
    (SELECT pgsize FROM dbstat WHERE name=? LIMIT 2049)`);
  const pastSmallTable = writer.prepare('SELECT id FROM obs LIMIT 1 OFFSET 1024');
  const upgrading = !!obsolete.get();
  let slice = upgrading ? 16 : BATCH;
  function retireOldIndexes() {
    for (const { name } of obsolete.all()) {
      const stat = smallIndex && smallIndex.get(name);
      if (stat ? stat.pages > 2048 || stat.bytes > 8 * 1024 ** 2 : pastSmallTable.get()) continue;
      writer.exec(`DROP INDEX ${name}`);
    }
  }
  const expiredCounts = writer.prepare('DELETE FROM store_report_activity WHERE at<?');
  const expiredReporters = writer.prepare('DELETE FROM store_reporters_seen WHERE at<?');
  function reclaimablePages(capBytes = ceiling) {
    const { pages, free, size } = space.get();
    const live = pages - free, cap = Math.floor(capBytes / size);
    const reserve = Math.min(Math.floor(VACUUM_RESERVE_BYTES / size), Math.floor(live / 32), Math.max(0, cap - live));
    // New observations can reuse free pages without growing the file or moving
    // unrelated live B-trees. Reclaim small amounts only when the file exceeds its cap.
    const excess = free - reserve;
    return pages > cap || excess > Math.min(VACUUM_PAGES, reserve) ? excess : 0;
  }
  function vacuum(capBytes = ceiling, limit = VACUUM_PAGES) {
    const stats = evidence && space.get();
    if (evidence && stats.pages * stats.size + evidence.bytes <= capBytes) return false;
    const pages = Math.min(limit, reclaimablePages(capBytes - (evidence?.bytes ?? 0)));
    if (pages > 0) writer.exec(`PRAGMA incremental_vacuum(${pages})`);
    return pages > 0 && (!stats || space.get().pages < stats.pages);
  }
  function rawPass(now) {
    const started = performance.now(), limit = slice;
    let removed = expireObservations(writer, now, limit), worked = removed;
    // First recover holes left in shared compressed groups. Deleting newer usable
    // history before this space becomes reusable would needlessly shorten the window.
    backlog = removed === limit;
    const sparse = archive.hasSparse();
    if (sparse) archive.pack(true);
    if (removed < limit && !archive.hasSparse() && liveBytes(writer) > RAW_WATERMARK) {
      const batch = relieveRaw(writer, RAW_WATERMARK, now, Math.min(PRESSURE_BATCH, limit - removed));
      removed += batch.removed;
      worked += batch.worked;
      backlog ||= batch.full;
    }
    if (worked && !sparse) archive.pack();
    if (!worked && !sparse && upgrading) retireOldIndexes();
    // A cold legacy B-tree can make the first random deletes much slower than later ones.
    if (upgrading && worked) {
      const elapsed = performance.now() - started;
      if (elapsed > 150) slice = Math.max(16, Math.floor(limit / 2));
      else if (elapsed < 60) slice = Math.min(BATCH, limit * 2);
    }
    nextRawPass = now + (backlog || archive.hasSparse() ? backlogGap() : MINUTE);
    return removed;
  }
  function expireLegacy(now) {
    const batch = transaction(() => {
      const cutoff = Math.max(0, now - RAW_AGE);
      const before = Math.max(0, cutoff - COMPARISON_GRACE_MS);
      rawQueries(writer).floor.run({ cutoff });
      comparisonHistory(writer).expire(before, COMPARISON_PACKS_PER_PASS);
      return reclaimRawBatch(writer, before, rawExpiryCursor);
    });
    rawExpiryCursor = batch.next;
    return batch.removed;
  }
  // Reclaim at most ~25% of the main thread: the next backlog pass waits three times as long as the last one took
  // (a 4 GB upgrade on the owner's node otherwise kept the thread 93% busy and dashboard reads timed out).
  let lastPassMs = 0;
  const backlogGap = () => Math.max(250, Math.round(lastPassMs * 3));
  const timed = (fn) => {
    const started = performance.now();
    try { return fn(); } finally { lastPassMs = performance.now() - started; }
  };
  // Yield the writer between slices. Large upgrades continue to reclaim space even while the feed is quiet.
  function reclaimLater(now, targetBytes) {
    if (continuation) return;
    continuation = setTimeout(() => {
      continuation = undefined;
      try {
        const more = timed(() => transaction(() => {
          if (backlog || archive.hasSparse()) rawPass(now);
          if (!backlog && liveBytes(writer) > targetBytes) {
            backlog = !!fitBudget(writer, targetBytes, now, Math.min(slice, PRESSURE_BATCH), ceiling).moreRaw;
          }
          vacuum();
          return backlog;
        }));
        if (more || archive.hasSparse() || reclaimablePages() > 0) reclaimLater(now, targetBytes);
      } catch { process.emitWarning('Store reclamation deferred until the next prune'); }
    }, backlogGap());
    continuation.unref();
  }
  const totalBytes = () => {
    const { pages, free, size } = space.get();
    return (pages - free) * size + (evidence?.bytes ?? 0);
  };
  const packAsset = packs && writer.prepare('SELECT asset FROM store_candle_packs WHERE asset>? ORDER BY asset LIMIT 1');
  const ranked = packs && writer.prepare(highestRanked);
  const scarceHistory = packs && writer.prepare(`SELECT id FROM assets a WHERE
    EXISTS (SELECT 1 FROM candles WHERE asset=a.id)
    OR EXISTS (SELECT 1 FROM store_candle_packs WHERE asset=a.id)
    ORDER BY a.views, ${rank} DESC NULLS FIRST, a.id DESC`);
  const deleteCandles = packs && boundedCandleDelete(writer);

  function* expirePosts(now, result, target = 0) {
    if (!hasPosts.get()) return;
    const before = Math.max(0, now - 30 * DAY);
    // Use the time index for the social schema. Advance past official rows
    // as well, so even a fully protected range takes bounded reads.
    const indexed = !!writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='social_posts_time'").get();
    const page = writer.prepare(indexed
      ? 'SELECT rowid,ts,id,key,channel FROM posts WHERE ts<? AND (ts,id,key)>(?,?,?) ORDER BY ts,id,key LIMIT ?'
      : 'SELECT rowid,ts,channel FROM posts WHERE rowid>? ORDER BY rowid LIMIT ?');
    const erase = writer.prepare('DELETE FROM posts WHERE rowid IN (SELECT value FROM json_each(?))');
    let rows, after = { ts: Number.MIN_SAFE_INTEGER, id: '', key: '', rowid: Number.MIN_SAFE_INTEGER };
    do {
      if (target && totalBytes() <= target) return;
      rows = indexed ? page.all(before, after.ts, after.id, after.key, POST_ROWS_PER_BATCH)
        : page.all(after.rowid, POST_ROWS_PER_BATCH);
      if (!rows.length) return;
      const expired = rows.filter(row => row.ts !== null && row.ts < before && row.channel !== null && row.channel !== 'soc/official');
      if (expired.length) {
        result.posts += transaction(() => erase.run(JSON.stringify(expired.map(row => row.rowid))).changes);
      }
      after = rows.at(-1);
      yield;
    } while (rows.length === POST_ROWS_PER_BATCH);
  }

  function* relieveSegments(now, target, result) {
    const cutoff = Math.max(0, now - RAW_AGE);
    for (;;) {
      const available = Math.max(0, target - totalBytes() + evidence.bytes);
      const batch = evidence.expireBatch(cutoff, Math.min(RAW_WATERMARK, available), now);
      if (!batch) return;
      result.obs += batch.count;
      yield;
    }
  }

  function* relievePressure(now, target, result) {
    yield* relieveSegments(now, target, result);
    const preserveFrom = Math.max(0, now - RAW_AGE - COMPARISON_GRACE_MS);
    for (const options of [{ preserveFrom }, { preserveFrom, tailBefore: now - 30_000 }]) {
      let cursor;
      do {
        if (totalBytes() <= target) return;
        const batch = transaction(() => reclaimRawBatch(writer, now + 1, cursor, options));
        result.obs += batch.removed;
        cursor = batch.next;
        yield;
      } while (cursor);
    }
    while (totalBytes() > target && archive.hasSparse()) {
      transaction(() => archive.pack(true));
      yield;
    }
    // Each registered package evictor owns a bounded batch. Drain it before
    // advancing to the next tier, retaining the existing priority order.
    for (const evict of evictors.get(writer) ?? []) {
      let removed;
      do {
        const bytes = totalBytes();
        if (bytes <= target) return;
        removed = transaction(() => {
          const n = evict(writer, { now, targetBytes: target - evidence.bytes, liveBytes: bytes - evidence.bytes });
          if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('Expected number of evicted rows');
          return n;
        });
        yield;
      } while (removed);
    }
    if (totalBytes() <= target) return;
    const candidates = scarceHistory.all();
    yield;
    for (const { id } of candidates) {
      let more;
      do {
        if (totalBytes() <= target) return;
        if (protectedAt(id, now)) break;
        const batch = transaction(() => packs.removeBatch(id));
        result.candles += batch.removed;
        more = batch.more;
        yield;
      } while (more);
      // Recheck the protection on each batch, including after a user action
      // while the sweep is suspended between two parts of the same history.
      while (totalBytes() > target && !protectedAt(id, now)) {
        const removed = transaction(() => deleteCandles.run(id, CANDLE_PRUNE_ROWS).changes);
        result.candles += removed;
        yield;
        if (removed < CANDLE_PRUNE_ROWS) break;
      }
      yield;
    }
  }

  function finish(result, target) {
    result.liveBytes = totalBytes();
    result.overBudgetBytes = Math.max(0, result.liveBytes - target);
  }

  function* expirePacks(now, result, target = 0) {
    const hour = 60 * MINUTE, cutoff = Math.max(0, now - 90 * DAY);
    let cursor = 0;
    do {
      if (target && totalBytes() <= target) return;
      const batch = transaction(() => packs.expireBatch(cutoff - cutoff % hour, cursor));
      result.candles += batch.removed;
      cursor = batch.next;
      yield;
    } while (cursor !== null);
  }

  function* budgetSteps(now, target, capBytes, result, withPosts) {
    if (withPosts) {
      yield* expirePosts(now, result, target);
      yield* expirePacks(now, result, target);
    }
    if (totalBytes() > target) yield* relievePressure(now, target, result);
    while (vacuum(capBytes, 128)) yield;
    finish(result, target);
  }

  function callHook(hook, context) {
    const steps = hook(writer, context);
    if (typeof steps?.then === 'function') throw new TypeError('Pruning hook returned a promise');
    return steps;
  }

  function* postHistorySteps(now, result, steps) {
    yield* expirePosts(now, result);
    if (steps) {
      while (!transaction(() => steps.next()).done) yield;
    }
  }

  function* hourlySteps(now, profile, limits, target, capBytes, result) {
    // Let the normal journal cadence compact larger projections. Forcing a
    // materialization here would make the first prune slice a bulk write.
    flushAssetRanks(PROJECTION_ROWS_PER_PRUNE); yield;
    flushCandleProjection(PROJECTION_ROWS_PER_PRUNE); yield;
    flushMarketProjection(PROJECTION_ROWS_PER_PRUNE); yield;
    evidence.comparisons?.flushProjection(PROJECTION_ROWS_PER_PRUNE); yield;
    yield* relieveSegments(now, target, result);
    nextRawPass = now + MINUTE;
    result.obs += expireLegacy(now);
    yield;
    const countsBefore = Math.floor((now - 60 * MINUTE) / 1000) * 1000;
    const trimCounts = writer.prepare(`DELETE FROM store_report_activity WHERE (at,reporter) IN
      (SELECT at,reporter FROM store_report_activity WHERE at<? ORDER BY at,reporter LIMIT 512)`);
    while (transaction(() => trimCounts.run(countsBefore).changes) === 512) yield;
    yield;
    const trimReporters = pruneByKey(writer, 'store_reporters_seen', ['reporter'], 'at<?', now - DAY);
    while (!transaction(() => trimReporters.next()).done) yield;
    yield;

    yield* expirePacks(now, result);
    const top = new Set(ranked.all(limits.keptAssets).map(row => row.id));
    yield;
    let asset = '';
    while ((asset = packAsset.get(asset)?.asset) !== undefined) {
      let more;
      do {
        if (top.has(asset) || protectedAt(asset, now)) break;
        const batch = transaction(() => packs.removeBatch(asset));
        result.candles += batch.removed;
        more = batch.more;
        yield;
      } while (more);
      yield;
    }
    result.candles += transaction(() => retainedCandles.prune(now, profile));
    yield;
    yield* expirePosts(now, result);
    const context = { now, profile, limits, postsBefore: Math.max(0, now - 30 * DAY) };
    for (const hook of hooks) {
      const steps = transaction(() => callHook(hook, context));
      yield;
      if (typeof steps?.next === 'function') {
        while (!transaction(() => steps.next()).done) yield;
        yield;
      }
    }
    if (totalBytes() > target) yield* relievePressure(now, target, result);
    while (vacuum(capBytes, 128)) yield;
    finish(result, target);
  }

  function resultAt(target) {
    const result = { obs: 0, candles: 0, posts: 0 };
    finish(result, target);
    return result;
  }

  function* whileCurrent(steps, current, result) {
    while (current()) {
      if (steps.next().done) return;
      yield;
    }
    result.cancelled = true;
  }

  function queueBudget(now, target, capBytes, current, withPosts) {
    const result = resultAt(target);
    const steps = budgetSteps(now, target, capBytes, result, withPosts);
    const queued = maintenance.enqueue('budget', whileCurrent(steps, current, result), result, !withPosts);
    if (queued === result) finish(result, target);
    return queued;
  }

  function* observeSteps(now) {
    yield* relieveSegments(now, ceiling, { obs: 0 });
    yield* evidence.expireMetadata(now);
    expireLegacy(now);
    yield;
    vacuum(ceiling, 128);
  }

  return {
    close() { clearTimeout(continuation); maintenance?.close(); retainedCandles?.stop(); close(); },
    flushObservations() { deferred?.flush(); },
    observationFileBytes() { return evidence?.bytes ?? 0; },
    ...(maintenance && {
      reclaimStorage(target, now, capBytes, current) {
        return queueBudget(now, target, capBytes, current, true);
      },
      expirePostHistory(now, steps) {
        const result = { posts: 0 };
        return maintenance.enqueue(steps ? 'social' : 'posts', postHistorySteps(now, result, steps), result);
      },
      stopPruning: maintenance.close,
    }),
    fitStorageBudget(targetBytes, now) {
      return maintenance ? queueBudget(now, targetBytes, ceiling, () => true, false)
        : transaction(() => fitBudget(writer, targetBytes, now));
    },
    maintainObservations(now) {
      if (nextRawPass === null) { nextRawPass = now + MINUTE; nextLegacySlice = now + 5000; return; }
      if (evidence && now >= nextLegacySlice) {
        // A legacy database can hold many expired comparison packs and their
        // key rows. Reclaim them alongside raw spans without a startup burst.
        expireLegacy(now);
        nextLegacySlice = now + 5000;
      }
      if (now < nextRawPass) return;
      if (maintenance) {
        nextRawPass = now + MINUTE;
        maintenance.enqueue('observations', observeSteps(now), {}, true);
        return;
      }
      timed(() => transaction(() => {
        rawPass(now);
        if (!backlog && !archive.hasSparse() && liveBytes(writer) > STEADY_BYTES) {
          fitBudget(writer, STEADY_BYTES, now, Math.min(slice, PRESSURE_BATCH), ceiling);
        }
        vacuum();
      }));
      // rawPass planned its next run before the pass finished; apply the measured duty cycle.
      if (backlog || archive.hasSparse()) nextRawPass = Math.max(nextRawPass, now + backlogGap());
    },
    /** Remove a bounded batch under byte pressure. Return the number removed or zero at the protected floor. */
    onEvict(fn) { return registerEvictor(writer, fn); },
    /** Register a pruning hook or a generator that yields between committed batches. */
    onPrune(fn) {
      if (typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction') {
        throw new TypeError('Expected a synchronous pruning hook');
      }
      hooks.add(fn);
      return () => hooks.delete(fn);
    },
    // sync: finish every step before returning (the default runs in short slices and resolves result.done).
    prune({ now = Date.now(), profile = defaultProfile, capBytes, sync = false } = {}) {
      integer(now, 'now');
      const limits = limitsFor(profile);
      const targetBytes = ceiling = limits.storeBudgetMB * 1024 ** 2;
      if (maintenance) {
        const result = resultAt(targetBytes);
        const queued = maintenance.enqueue('hourly',
          hourlySteps(now, profile, limits, targetBytes, capBytes ?? targetBytes, result), result, true);
        if (sync) {
          maintenance.drain('hourly');
          finish(queued, targetBytes);
        } else if (queued === result) finish(result, targetBytes);
        return queued;
      }
      const steadyTarget = Math.min(targetBytes, STEADY_BYTES);
      const result = transaction(() => {
        const obs = rawPass(now);
        expiredCounts.run(Math.floor((now - 60 * MINUTE) / 1000) * 1000);
        expiredReporters.run(now - DAY);
        let candles = 0;
        for (const [tf, age, width] of lifetime) {
          const cutoff = Math.max(0, now - age);
          const before = cutoff - cutoff % width;
          candles += expire.run(tf, before).changes;
        }
        const floor = now - MARKET_POLICY.maxPriceAge;
        candles += cap.run(limits.keptAssets, floor).changes;
        const postsBefore = Math.max(0, now - 30 * DAY);
        const posts = hasPosts.get() ? writer.prepare(
          "DELETE FROM posts WHERE ts < ? AND channel <> 'soc/official'").run(postsBefore).changes : 0;
        for (const hook of hooks) {
          const steps = callHook(hook, { now, profile, limits, postsBefore });
          if (typeof steps?.next === 'function') for (const _ of steps) {}
        }

        const pressure = backlog ? { obs: 0, candles: 0 }
          : fitBudget(writer, steadyTarget, now, Math.min(slice, PRESSURE_BATCH), targetBytes);
        backlog ||= !!pressure.moreRaw;
        vacuum();
        const bytes = liveBytes(writer);
        return { obs: obs + pressure.obs, candles: candles + pressure.candles, posts,
          liveBytes: bytes, overBudgetBytes: Math.max(0, bytes - targetBytes) };
      });
      if (backlog || archive.hasSparse() || reclaimablePages() > 0) reclaimLater(now, steadyTarget);
      return result;
    },
  };
}
