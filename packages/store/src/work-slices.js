import { setImmediate } from 'node:timers/promises';

// Leave room for SQLite commit, a final row, and GC before the next turn.
export const WRITE_SLICE_MS = 15;
export const WRITE_SLICE_ROWS = 512;

export function* writeSlices(rows, transaction, write, maxRows = WRITE_SLICE_ROWS) {
  const iterator = rows[Symbol.iterator]();
  let done = false;
  while (!done) {
    const deadline = performance.now() + WRITE_SLICE_MS;
    transaction(() => {
      for (let i = 0; i < maxRows; i++) {
        const step = iterator.next();
        if (step.done) { done = true; break; }
        write(step.value);
        if (performance.now() >= deadline) break;
      }
    });
    if (!done) yield;
  }
}

export async function runSliced(steps, sliceMs = WRITE_SLICE_MS, signal) {
  for (;;) {
    const deadline = performance.now() + sliceMs;
    do {
      const step = signal?.aborted ? steps.throw(signal.reason) : steps.next();
      if (step.done) return step.value;
    } while (performance.now() < deadline);
    await setImmediate();
  }
}

// Array.sort cannot yield. Sort small runs, then merge them in input order
// when the comparison is equal, as a stable sort would.
export function* sortSlices(rows, compare) {
  const size = 1024;
  if (rows.length <= size) return rows.sort(compare);
  let input = new Array(rows.length), output = new Array(rows.length);
  for (let start = 0; start < rows.length; start += size) {
    const run = rows.slice(start, start + size).sort(compare);
    for (let i = 0; i < run.length; i++) input[start + i] = run[i];
    yield;
  }
  for (let width = size; width < rows.length; width *= 2) {
    for (let start = 0; start < rows.length; start += 2 * width) {
      let left = start, right = Math.min(start + width, rows.length);
      const middle = right, end = Math.min(start + 2 * width, rows.length);
      for (let i = start; i < end; i++) {
        if (right === end || (left < middle && compare(input[left], input[right]) <= 0)) output[i] = input[left++];
        else output[i] = input[right++];
        if ((i + 1) % size === 0) yield;
      }
    }
    [input, output] = [output, input];
  }
  return input;
}

export function finishSteps(steps) {
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}
