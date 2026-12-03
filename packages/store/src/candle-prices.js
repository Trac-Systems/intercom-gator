import { compareDecimal } from './values.js';

const CLOSE_FACTOR = 1.5;
const WICK_FACTOR = 1.45;

const agree = (a, b) => a > 0 && b > 0 && a <= 1.2 * b && b <= 1.2 * a;
// Pool candles can have several empty buckets between observations.
const candleNeighbourTime = width => width === 3_600_000 ? 6 * width : Math.max(2 * width, 15 * 60_000);
export const wickNeighbourTime = width => width === 60_000 ? 90 * width : candleNeighbourTime(width);

function neighbours(before, ts, after, distance) {
  return before && after && ts - before.ts <= distance && after.ts - ts <= distance;
}

function outside(value, low, high, factor) {
  return value < low / factor || value > high * factor;
}

const supportsClose = (value, reference) => reference > 0 && !outside(value, reference, reference, CLOSE_FACTOR);

function replacement(value, before, after, factor) {
  const num = +value, left = +before.close, right = +after.close;
  if (agree(num, left) || agree(num, right)) return;
  if (agree(left, right) && outside(num, Math.min(left, right), Math.max(left, right), factor)) {
    return [before.close, after.close];
  }
  // A bad boundary print can also leave a neighbour with a bad close. Use
  // its open only when the other bar corroborates that level.
  const earlier = +before.open, later = +after.open;
  if (agree(earlier, right) && outside(num, Math.min(earlier, right), Math.max(earlier, right), factor)) {
    return [before.open, after.close];
  }
  if (agree(left, later) && outside(num, Math.min(left, later), Math.max(left, later), factor)) {
    return [before.close, after.open];
  }
}

export function historicalClose(bar, width, asset, tf, read) {
  const { close, opening, previous } = bar;
  const value = +close;
  if (supportsClose(value, +previous)) return { close };
  const distance = candleNeighbourTime(width);
  const before = previous ?? read({ asset, tf, from: Math.max(0, bar.ts - distance), to: bar.ts }, true)?.close;
  if (!before || supportsClose(value, +before)) return { close };
  const after = read({ asset, tf, from: bar.ts + 1, to: bar.ts + distance + 1 }, false)?.close;
  if (agree(+before, +after) && outside(value, Math.min(+before, +after), Math.max(+before, +after), CLOSE_FACTOR)) {
    return { close: opening ? before : after };
  }
  return { close };
}

export function cleanCandle(earlier, before, bar, after, later, width) {
  const distance = wickNeighbourTime(width);
  if (!neighbours(before, bar.ts, after, distance)) return;
  // Fast path for a bar whose entire range fits near at least one adjacent close.
  const left = +before.close, right = +after.close, low = +bar.low, high = +bar.high;
  if ((agree(low, left) && agree(high, left)) || (agree(low, right) && agree(high, right))) return;
  const bodyTime = width === 60_000 ? 30 * width : candleNeighbourTime(width);
  const nearby = neighbours(before, bar.ts, after, bodyTime);
  const open = (nearby && replacement(bar.open, before, after, CLOSE_FACTOR)?.[0]) || bar.open;
  const close = (nearby && replacement(bar.close, before, after, CLOSE_FACTOR)?.[1]) || bar.close;
  if (!nearby && !(agree(+open, +close) && agree(+open, left) && agree(+close, right))) return;
  let lows = replacement(bar.low, before, after, WICK_FACTOR);
  let highs = replacement(bar.high, before, after, WICK_FACTOR);
  const bodyLow = Math.min(+open, +close), bodyHigh = Math.max(+open, +close);
  const checkLow = !lows && low < bodyLow / WICK_FACTOR;
  const checkHigh = !highs && high > bodyHigh * WICK_FACTOR;
  if ((checkLow || checkHigh) && agree(bodyLow, bodyHigh)) {
    // One bad price can reach the wick of one bar and the close of the next.
    // Check that neighbouring close with the surrounding bodies first.
    const left = neighbours(earlier, before.ts, bar, distance) && replacement(before.close, earlier, bar, CLOSE_FACTOR)?.[1];
    const right = neighbours(bar, after.ts, later, distance) && replacement(after.close, bar, later, CLOSE_FACTOR)?.[0];
    const previous = left ? { ...before, close: left } : before;
    const next = right ? { ...after, close: right } : after;
    if (left || right) {
      if (checkLow) lows = replacement(bar.low, previous, next, WICK_FACTOR);
      if (checkHigh) highs = replacement(bar.high, previous, next, WICK_FACTOR);
    }
  }
  const lowSpike = lows && low < Math.min(...lows);
  const highSpike = highs && high > Math.max(...highs);
  if (open === bar.open && close === bar.close && !lowSpike && !highSpike) return;

  const upper = [open, close, ...(highSpike ? highs : [])].sort(compareDecimal).at(-1);
  const lower = [open, close, ...(lowSpike ? lows : [])].sort(compareDecimal)[0];
  return [open, highSpike || compareDecimal(bar.high, upper) < 0 ? upper : bar.high,
    lowSpike || compareDecimal(bar.low, lower) > 0 ? lower : bar.low, close];
}
