import { observationAccessors } from './observations.js';
import { openDatabase, retirePriceIndexes } from './database.js';
import { candleAccessors } from './candles.js';
import { marketAccessors } from './markets.js';
import { pruneAccessors } from './prune.js';
import { recordAccessors } from './records.js';
import { migrations } from './schema.js';
import { deferredWrites, sourceTransactions } from './deferred-writes.js';
import { segmentObservationSteps } from './segment-observations.js';
import { finishSteps, runSliced, WRITE_SLICE_MS } from './work-slices.js';
export { detectProfile, PREVIOUS_STORE_DEFAULTS_MB, PROFILE_LIMITS } from './profile.js';

/** @param {{file: string, profile?: string, migrations?: import('./database.js').Migration[],
 * segmented?: boolean, clock?: () => number}} options */
export function openStore(options) {
  return finishSteps(openStoreSteps(options));
}

/** Open the daemon's store while yielding between recovery batches. */
export function openStoreAsync(options) {
  return runSliced(openStoreSteps(options), WRITE_SLICE_MS, options.signal);
}

function* openStoreSteps(options) {
  const db = openDatabase(options, migrations);
  let deferred;
  try {
    if (options.segmented) {
      retirePriceIndexes(db.writer);
      db.deferred = deferred = deferredWrites(db);
    }
    const observations = observationAccessors(db);
    const sources = sourceTransactions(db.transaction, !!deferred);
    db.batchWrites = sources.batchWrites;
    if (deferred) {
      const close = db.close;
      db.close = () => {
        deferred.stop();
        try { sources.flush(); deferred.flush(); } finally {
          try { db.evidence?.close(); } finally { close(); }
        }
      };
      db.evidence = yield* segmentObservationSteps(db, observations, options.clock ?? Date.now,
        { maxLatestPairs: options.maxLatestPairs });
    }
    const { receiptRows, latestObservation, recordReportActivity, ...legacy } = observations;
    const markets = yield* marketAccessors(db);
    const { stopCandleRepair, ...candles } = yield* candleAccessors(db, options.clock ?? Date.now);
    const close = db.close;
    db.close = () => { stopCandleRepair(); close(); };
    const store = {
      ...db, ...markets, ...recordAccessors(db), ...candles, ...legacy, ...pruneAccessors({ ...db, ...markets, ...candles }),
    };
    if (db.evidence) {
      const evidence = db.evidence;
      yield* evidence.recoverActivity(store.recordMarketActivity);
      store.insertObservations = evidence.insertObservations;
      store.nearestObservation = evidence.nearestObservation;
      store.reportsSince = evidence.reportsSince;
      store.observations = options => evidence.observations(options);
      store.checkedPrices = (...args) => {
        const prices = evidence.comparisons?.prices(...args) ?? [];
        if (prices.length < 2) prices.push(...legacy.checkedPrices(...args));
        return prices.slice(0, 2);
      };
    }
    return store;
  } catch (error) {
    deferred?.stop();
    db.close();
    throw error;
  }
}
