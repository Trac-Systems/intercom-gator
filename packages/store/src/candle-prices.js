const CLOSE_FACTOR = 1.5;

const agree = (a, b) => a > 0 && b > 0 && a <= 1.2 * b && b <= 1.2 * a;
const candleNeighbourTime = width => width === 3_600_000 ? 6 * width : Math.max(2 * width, 15 * 60_000);

function neighbours(before, ts, after, distance) {
  return before && after && ts - before.ts <= distance && after.ts - ts <= distance;
}

function outside(value, low, high, factor) {
  return value < low / factor || value > high * factor;
}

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

export function historicalClose(bar, width, read) {
  const { close, opening, previous } = bar;
  if (agree(+close, +previous)) return { close };
  const distance = candleNeighbourTime(width);
  const rows = read(Math.max(0, bar.ts - distance), bar.ts + distance + 1, 2 * Math.ceil(distance / width) + 1);
  const i = rows.findIndex(row => row.ts === bar.ts);
  const before = rows[i - 1], after = rows[i + 1];
  const prices = neighbours(before, bar.ts, after, distance) && replacement(close, before, after, CLOSE_FACTOR);
  return { close: prices ? (opening ? prices[0] : prices[1]) : close };
}
