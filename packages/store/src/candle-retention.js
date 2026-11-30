import { limitsFor } from './profile.js';

export const CANDLE_PRUNE_ROWS = 512;
const ASSETS_PER_PASS = 96;
const PASS_MS = 2000;

// Legacy history uses a single large B-tree. Resume by indexed asset key and
// commit a limited number of row deletions before yielding to the daemon.
export function candleRetention({ writer, transaction, lifetime, highestRanked, protectedAsset }) {
  writer.exec(`CREATE TABLE IF NOT EXISTS store_candle_prune (
    id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL, profile TEXT NOT NULL,
    asset TEXT NOT NULL DEFAULT '', resume INTEGER NOT NULL DEFAULT 0, nextAt INTEGER, nextProfile TEXT
  ) STRICT`);
  const job = writer.prepare('SELECT * FROM store_candle_prune WHERE id=1');
  const request = writer.prepare(`INSERT INTO store_candle_prune(id,at,profile) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET nextAt=excluded.at,nextProfile=excluded.profile
    WHERE excluded.at>=coalesce(nextAt,store_candle_prune.at)`);
  const advance = writer.prepare('UPDATE store_candle_prune SET asset=?,resume=? WHERE id=1');
  const finish = writer.prepare('DELETE FROM store_candle_prune WHERE id=1');
  const restart = writer.prepare(`UPDATE store_candle_prune
    SET at=nextAt,profile=nextProfile,asset='',resume=0,nextAt=NULL,nextProfile=NULL WHERE id=1`);
  const next = writer.prepare('SELECT asset FROM candles WHERE asset>? ORDER BY asset LIMIT 1');
  const ranked = writer.prepare(highestRanked);
  const drop = boundedCandleDelete(writer, true);
  const expire = writer.prepare(`DELETE FROM candles WHERE (asset,tf,ts) IN (
    SELECT asset,tf,ts FROM candles WHERE asset=? AND tf=? AND ts<? ORDER BY ts LIMIT ?)`);
  let savedAt, savedProfile, keep;

  function step({ at, profile, asset, resume, nextAt }) {
    if (savedAt !== at || savedProfile !== profile || !keep) {
      keep = new Set(ranked.all(limitsFor(profile).keptAssets).map(row => row.id));
      savedAt = at;
      savedProfile = profile;
    }
    let remaining = CANDLE_PRUNE_ROWS;
    for (let i = 0; i < ASSETS_PER_PASS; i++) {
      if (!resume) asset = next.get(asset)?.asset;
      if (!asset) {
        if (nextAt === null) finish.run();
        else restart.run();
        keep = undefined;
        return CANDLE_PRUNE_ROWS - remaining;
      }
      if (keep.has(asset) || protectedAsset(asset, at)) {
        for (const [tf, age, width] of lifetime) {
          const cutoff = Math.max(0, at - age);
          remaining -= expire.run(asset, tf, cutoff - cutoff % width, remaining).changes;
          if (!remaining) break;
        }
      } else {
        // Bars with sample times past this sweep's cutoff belong to the next one.
        remaining -= drop.run(asset, at, remaining).changes;
      }
      if (!remaining) break;
      resume = false;
    }
    advance.run(asset, Number(!remaining));
    return CANDLE_PRUNE_ROWS - remaining;
  }

  let timer;
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      try {
        const active = job.get();
        if (!active) return;
        transaction(() => step(active));
      } catch (error) { process.emitWarning(error, { code: 'GATOR_CANDLE_PRUNE' }); }
      schedule();
    }, PASS_MS);
    timer.unref();
  }
  if (job.get()) schedule();
  return {
    prune(now, profile) {
      const active = job.get();
      request.run(now, profile);
      if (!active) keep = undefined;
      const removed = active ? 0 : step(job.get());
      if (job.get()) schedule();
      return removed;
    },
    stop: () => clearTimeout(timer),
  };
}

export function boundedCandleDelete(writer, earlierOnly = false) {
  return writer.prepare(`DELETE FROM candles WHERE (asset,tf,ts) IN (
    SELECT asset,tf,ts FROM candles WHERE asset=?${earlierOnly ? ' AND lastTs<=?' : ''} ORDER BY tf,ts LIMIT ?)`);
}
