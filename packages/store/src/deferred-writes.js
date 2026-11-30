import { EVIDENCE_FRAME_MS } from './evidence-segments.js';

const MAX_WRITES = 65_536;
// Live projections are durable on each flush. Allow repeated updates to share
// an index write, with a separate cap for callers that flush ahead of the timer.
export const PROJECTION_COMPACT_MS = 300_000;
export const PROJECTION_COMPACT_BATCHES = PROJECTION_COMPACT_MS / EVIDENCE_FRAME_MS - 1;
// Pending entries are visible to synchronous readers. A failed nested or
// outer transaction restores them alongside SQLite's savepoint or rollback.
export function deferredWrites({ transaction, inTransaction, onRollback }) {
  const groups = new Map();
  let count = 0, beforeFlush;
  function group(name, write, committed) {
    if (groups.has(name)) throw new Error('Duplicate deferred write group ' + name);
    const rows = new Map();
    groups.set(name, { rows, write, committed });
    return {
      get: key => rows.get(key),
      values: () => rows.values(),
      delete(key) {
        const old = rows.get(key);
        if (!rows.delete(key)) return;
        count--;
        onRollback(() => { rows.set(key, old); count++; });
      },
      set(key, row) {
        const had = rows.has(key), old = rows.get(key);
        if (!had && count >= MAX_WRITES) throw new Error('Deferred store write limit reached');
        rows.set(key, row);
        if (!had) count++;
        onRollback(() => {
          if (had) rows.set(key, old);
          else { rows.delete(key); count--; }
        });
      },
    };
  }

  function flush({ seal = true } = {}) {
    if (inTransaction()) return;
    if (seal) beforeFlush?.();
    if (!count) return;
    transaction(() => {
      for (const { rows, write } of groups.values()) {
        for (const row of rows.values()) write(row);
      }
    });
    const callbacks = [];
    for (const { rows, committed } of groups.values()) {
      if (rows.size && committed) callbacks.push(committed);
      rows.clear();
    }
    count = 0;
    for (const fn of callbacks) fn();
  }

  const timer = setInterval(() => {
    try { flush(); }
    catch (error) { process.emitWarning(error, { code: 'GATOR_STORE_WRITE' }); }
  }, EVIDENCE_FRAME_MS);
  timer.unref();
  return {
    group, flush,
    relieve() { if (count >= MAX_WRITES * 0.75) flush({ seal: false }); },
    beforeFlush(fn) { beforeFlush = fn; },
    stop: () => clearInterval(timer),
  };
}

// Independent source jobs can share one commit after their network reads.
// Each job still gets a savepoint and resolves only after the common commit.
export function sourceTransactions(transaction, enabled) {
  let queued = [], timer;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const jobs = queued;
    queued = [];
    if (!jobs.length) return;
    if (jobs.length === 1) {
      const job = jobs[0];
      try { job.resolve(transaction(job.write)); }
      catch (error) { job.reject(error); }
      return;
    }
    const results = [];
    try {
      transaction(() => {
        for (const { write } of jobs) {
          try { results.push({ ok: true, value: transaction(write) }); }
          catch (error) { results.push({ ok: false, error }); }
        }
      });
      for (let i = 0; i < jobs.length; i++) {
        const { ok, value, error } = results[i];
        if (ok) jobs[i].resolve(value);
        else jobs[i].reject(error);
      }
    } catch (error) {
      for (const job of jobs) job.reject(error);
    }
  }
  return {
    flush,
    batchWrites: enabled ? write => new Promise((resolve, reject) => {
      queued.push({ write, resolve, reject });
      if (queued.length >= 16) flush();
      else if (!timer) timer = setTimeout(flush, 1250);
    }) : async write => transaction(write),
  };
}
