// Each operation commits independently. Give API callbacks most of the writer's
// time even when a large backlog takes many passes to reclaim.
const SLICE_MS = 50;

// Traverse by the existing primary key. Applying the expiry predicate after
// finding the upper bound also limits scans through protected rows.
export function* pruneByKey(db, table, keys, condition, ...args) {
  const columns = keys.join(',');
  const key = keys.length === 1 ? columns : `(${columns})`;
  const markers = keys.length === 1 ? '?' : `(${keys.map(() => '?').join(',')})`;
  const first = db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns} LIMIT 512`);
  const next = db.prepare(`SELECT ${columns} FROM ${table} WHERE ${key}>${markers} ORDER BY ${columns} LIMIT 512`);
  const dropFirst = db.prepare(`DELETE FROM ${table} AS c WHERE ${key}<=${markers} AND (${condition})`);
  const dropNext = db.prepare(`DELETE FROM ${table} AS c WHERE ${key}>${markers} AND ${key}<=${markers} AND (${condition})`);
  let after;
  for (;;) {
    const rows = after ? next.all(...after) : first.all();
    if (!rows.length) return;
    const through = keys.map(column => rows.at(-1)[column]);
    if (after) dropNext.run(...after, ...through, ...args);
    else dropFirst.run(...through, ...args);
    after = through;
    yield;
    if (rows.length < 512) return;
  }
}

export function pruneSlices() {
  const jobs = new Map();
  let timer, closed = false;

  function schedule(delay) {
    if (!jobs.size || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      run();
    }, delay);
    timer.unref();
  }

  function run() {
    const job = jobs.get('hourly') ?? jobs.get('budget') ?? jobs.values().next().value;
    const start = performance.now();
    try {
      do {
        const step = job.steps.next();
        if (step.done) {
          jobs.delete(job.kind);
          job.resolve();
          break;
        }
      } while (performance.now() - start < SLICE_MS);
    } catch (error) {
      jobs.delete(job.kind);
      job.reject(error);
    } finally {
      schedule(Math.max(15, Math.ceil((performance.now() - start) * 3)));
    }
  }

  return {
    enqueue(kind, steps, result, immediate = false) {
      if (closed) return { ...result, cancelled: true, done: Promise.resolve() };
      if (jobs.has(kind)) return jobs.get(kind).result;
      let resolve, reject;
      const done = new Promise((ok, fail) => { resolve = ok; reject = fail; });
      jobs.set(kind, { kind, steps, result, resolve, reject });
      result.done = done;
      // Some direct store callers only inspect the work completed in the first
      // slice. Report background failures even when nobody awaits the sweep.
      done.catch(error => process.emitWarning(error, { code: 'GATOR_STORE_PRUNE' }));
      if (immediate && !timer) run();
      else schedule(1);
      return result;
    },
    /** Run one queued job to completion now (tests and callers that need the finished result). */
    drain(kind) {
      const job = jobs.get(kind);
      if (!job) return;
      try {
        while (!job.steps.next().done) {}
      } catch (error) {
        jobs.delete(kind);
        job.reject(error);
        throw error;
      }
      jobs.delete(kind);
      job.resolve();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      for (const job of jobs.values()) {
        job.result.cancelled = true;
        job.resolve();
      }
      jobs.clear();
    },
  };
}
