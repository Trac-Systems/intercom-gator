import { openEvidenceSegments, MAX_PENDING_RECEIPTS } from './evidence-segments.js';
import { BLOCK_BYTES, fields, OBS_SPAN_MS, quoteFields, sameQuote } from './observations.js';
import { previousTick } from './observation-codec.js';
import { decimal, integer, page, timeRange } from './values.js';
import { comparisonHistory } from './comparison-history.js';

const DAY = 86_400_000;
const MAX_LATEST_PAIRS = 262_144;
const PAIR_FILTER_WORDS = 1 << 18;
const pair = (market, reporter) => market + '\0' + reporter;
const receipt = row => ({ ...row, id: -row.seq, ordinal: 0 });
const later = (a, b) => !b || a.srcTs > b.srcTs || (a.srcTs === b.srcTs && a.seq > b.seq);

// A negative match skips a segment search. Evictions and rollbacks leave
// bits set because extra matches only cause a read.
function pairFilter() {
  const words = new Uint32Array(PAIR_FILTER_WORDS);
  return (key, add = false) => {
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    const step = (hash >>> 16) | 1;
    for (let i = 0; i < 4; i++, hash += step) {
      const word = (hash >>> 5) & (PAIR_FILTER_WORDS - 1), mask = 1 << (hash & 31);
      if (add) words[word] |= mask;
      else if (!(words[word] & mask)) return false;
    }
    return true;
  };
}

export function* segmentObservationSteps(db, legacy, clock, { maxLatestPairs = MAX_LATEST_PAIRS } = {}) {
  const { writer, reader, transaction, inTransaction, onRollback, deferred } = db;
  const files = openEvidenceSegments(db.file + '.evidence');
  writer.exec(`CREATE TABLE IF NOT EXISTS store_evidence_retired (
    market TEXT NOT NULL, reporter TEXT NOT NULL, srcTs INTEGER NOT NULL, row TEXT NOT NULL,
    PRIMARY KEY(market,reporter)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS store_evidence_reset (
    market TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS store_evidence_ids (
    id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER NOT NULL
  ) STRICT;`);
  const state = writer.prepare('SELECT obsFrom,seq,archivedThrough FROM store_retention,store_obs_clock');
  // The legacy writer never extended a span beyond OBS_SPAN_MS. A timestamp
  // above this indexed bound cannot match or extend any of the upgrade rows.
  const legacyTail = writer.prepare('SELECT max(srcTs) AS at FROM obs').get().at;
  const legacyUntil = legacyTail === null ? -Infinity : legacyTail + OBS_SPAN_MS;
  const save = writer.prepare('UPDATE store_obs_clock SET seq=max(seq,?)');
  const seqWrite = deferred.group('receipt sequence', seq => save.run(seq));
  const reserve = writer.prepare(`INSERT INTO store_evidence_ids VALUES (1,?)
    ON CONFLICT(id) DO UPDATE SET seq=excluded.seq WHERE excluded.seq>seq`);
  const saveRetired = writer.prepare(`INSERT INTO store_evidence_retired VALUES (?,?,?,?)
    ON CONFLICT(market,reporter) DO UPDATE SET srcTs=excluded.srcTs,row=excluded.row WHERE excluded.srcTs>srcTs`);
  const saveReset = writer.prepare(`INSERT INTO store_evidence_reset VALUES (?,?,?)
    ON CONFLICT(market) DO UPDATE SET seq=excluded.seq,at=excluded.at WHERE excluded.seq>seq`);
  const retiredPage = writer.prepare(`SELECT market,reporter,srcTs FROM store_evidence_retired
    WHERE (market,reporter)>(?,?) ORDER BY market,reporter LIMIT 512`);
  const expireRetired = writer.prepare('DELETE FROM store_evidence_retired WHERE market=? AND reporter=?');
  const allRetired = reader.prepare('SELECT row FROM store_evidence_retired WHERE srcTs>=?');
  const retiredMarket = reader.prepare('SELECT row FROM store_evidence_retired WHERE market=?');
  const retiredPair = writer.prepare('SELECT row FROM store_evidence_retired WHERE market=? AND reporter=?');
  const resetPage = writer.prepare('SELECT market,at FROM store_evidence_reset WHERE market>? ORDER BY market LIMIT 512');
  const expireReset = writer.prepare('DELETE FROM store_evidence_reset WHERE market=?');
  const knownMarket = writer.prepare('SELECT 1 FROM markets WHERE id=?');
  const latest = new Map(), latestKeys = new Map(), marketHeads = new Map(), pending = new Map();
  const resets = new Map(reader.prepare('SELECT market,seq FROM store_evidence_reset').all().map(row => [row.market, row.seq]));
  const pendingReports = deferred.group('report activity', ({ reporter, times }) => legacy.recordReportActivity(reporter, times));
  const initialState = state.get();
  const reserved = writer.prepare('SELECT seq FROM store_evidence_ids').get()?.seq ?? 0;
  let seq = Math.max(files.maxSeq, initialState.seq, reserved), floor = initialState.obsFrom;
  if (files.maxSeq > Math.max(initialState.seq, reserved)) reserve.run(files.maxSeq);
  files.discardCorrupt();
  let unsealed = [], unsealedBytes = 0;
  let archivedThrough = initialState.archivedThrough;
  let capped = false;
  const recovered = new Map();
  const now = clock(), loadedFrom = Math.max(0, now - DAY);
  const recordedPair = pairFilter();

  // Keep the receipt high-water mark per market even when its reporter heads
  // leave the cache. Pair rebindings can then reset evidence without scanning files.
  function noteMarket(row, tentative) {
    const old = marketHeads.get(row.market);
    if (old && old.srcTs >= row.srcTs && old.seq >= row.seq) return;
    marketHeads.set(row.market, { srcTs: Math.max(old?.srcTs ?? 0, row.srcTs), seq: Math.max(old?.seq ?? 0, row.seq) });
    if (tentative) onRollback(() => old ? marketHeads.set(row.market, old) : marketHeads.delete(row.market));
  }

  function remember(row, tentative) {
    let rows = latest.get(row.market);
    const old = rows?.get(row.reporter);
    if (!later(row, old)) return;
    if (!rows) latest.set(row.market, rows = new Map());
    rows.set(row.reporter, row);
    const key = pair(row.market, row.reporter);
    if (!(old?.srcTs >= loadedFrom) && row.srcTs >= loadedFrom) recordedPair(key, true);
    latestKeys.delete(key);
    latestKeys.set(key, row);
    if (tentative) onRollback(() => {
      if (old) {
        rows.set(row.reporter, old);
        latestKeys.set(key, old);
      }
      else {
        rows.delete(row.reporter);
        latestKeys.delete(key);
        if (!rows.size) latest.delete(row.market);
      }
    });
    if (!tentative) trimLatest();
  }

  function trimLatest() {
    while (latestKeys.size > maxLatestPairs) {
      const [key, row] = latestKeys.entries().next().value;
      const rows = latest.get(row.market);
      rows.delete(row.reporter);
      if (!rows.size) latest.delete(row.market);
      latestKeys.delete(key);
      capped = true;
    }
  }

  function restore(row) {
    if (row.srcTs < loadedFrom) return;
    noteMarket(row, false);
    remember(row, false);
  }
  let restored = 0;
  for (const { row } of allRetired.iterate(loadedFrom)) {
    restore(JSON.parse(row));
    if (++restored % 512 === 0) yield;
  }
  for (const row of files.rows({ from: loadedFrom })) {
    restore(row);
    if (row.seq > initialState.seq) {
      if (row.at >= now - DAY) {
        const prior = pendingReports.get(row.reporter);
        const times = prior?.times ?? new Map();
        times.set(row.at, (times.get(row.at) ?? 0) + 1);
        pendingReports.set(row.reporter, { reporter: row.reporter, times, last: Math.max(prior?.last ?? 0, row.at) });
      }
      recovered.set(row.market, Math.max(recovered.get(row.market) ?? 0, row.srcTs));
    }
    if (++restored % 512 === 0) yield;
  }
  if (seq > initialState.seq) seqWrite.set(1, seq);
  reader.function('segment_market_recent', (market, from) => Number(hasRecent(market, from)));
  reader.function('segment_reporter_seen', (reporter, saved) => Math.max(pendingReports.get(reporter)?.last ?? -1, saved ?? -1));

  function spill() {
    if (!unsealed.length) return;
    files.append(unsealed, seq);
    unsealed = [];
    unsealedBytes = 0;
    pending.clear();
  }
  deferred.beforeFlush(() => {
    spill();
    files.seal();
  });
  function prepareIngest() {
    if (inTransaction()) return;
    trimLatest();
    if (unsealed.length >= MAX_PENDING_RECEIPTS / 2 || unsealedBytes >= 8 * 1024 ** 2) spill();
    deferred.relieve();
  }

  function hasRecent(market, from) {
    return (marketHeads.get(market)?.srcTs ?? -Infinity) >= from;
  }

  function* rawRows(market, from, to, minFrom) {
    for (const row of pending.get(market) ?? []) if (row.srcTs >= from && row.srcTs <= to) yield row;
    yield* files.rows({ market, from, to, minFrom });
  }

  // `floor`: callers that only act on rows at or after it (a span check, a tolerance window) need not read older
  // history. Once the latest-pair map is capped, a pair evicted from it would otherwise be searched from the start
  // of the stored history for every received row (11-30: most of a busy node's CPU).
  function recentPair(market, reporter, floor = 0) {
    const current = latest.get(market)?.get(reporter);
    // At startup every segment row at or above loadedFrom participates in the
    // latest map. Thereafter we only remember a receipt if it beats the latest
    // one, including on a cache miss. An eviction removes the whole pair.
    if (!capped || current?.srcTs >= loadedFrom) return current;
    const saved = retiredPair.get(market, reporter);
    const retired = saved && JSON.parse(saved.row);
    let best = retired && later(retired, current) ? retired : current;
    const from = Math.max(0, best?.srcTs ?? 0, floor);
    if (from >= loadedFrom && !recordedPair(pair(market, reporter))) return best;
    // Files are written in receipt order. They can contain older quotes, so
    // only skip a frame when its maximum source time cannot beat the head.
    for (const row of rawRows(market, from, Number.MAX_SAFE_INTEGER, () => Math.max(from, best?.srcTs ?? 0))) {
      if (row.reporter === reporter && later(row, best)) best = row;
    }
    return best;
  }

  function latestByMarket(market) {
    if (!capped) return latest.get(market)?.values();
    const rows = new Map();
    for (const { row } of retiredMarket.iterate(market)) {
      const quote = JSON.parse(row);
      rows.set(quote.reporter, quote);
    }
    for (const row of rawRows(market, 0, Number.MAX_SAFE_INTEGER)) {
      if (later(row, rows.get(row.reporter))) rows.set(row.reporter, row);
    }
    return rows.values();
  }

  function historical(row) {
    return { ...row, priceUsd: null, baseVol24h: null, quoteVol24hUsd: null };
  }

  function asReceipt(row, current) {
    const found = receipt(row);
    if (current?.span === row.span) return later(current, row) ? historical(found) : found;
    const end = Math.min(row.firstTs + OBS_SPAN_MS, Number.MAX_SAFE_INTEGER);
    for (const newer of rawRows(row.market, row.srcTs + 1, end)) {
      if (newer.span === row.span) return historical(found);
    }
    return found;
  }

  function nearestObservation(market, reporter, ts, tolerance, pin) {
    const current = recentPair(market, reporter, ts - tolerance);
    if (current?.srcTs === ts) return receipt(current);
    const currentDistance = current ? Math.abs(current.srcTs - ts) : Infinity;
    let best = currentDistance <= tolerance ? current : undefined;
    let distance = Math.min(currentDistance, tolerance);
    for (const row of rawRows(market, ts - tolerance, ts + tolerance)) {
      if (row.reporter !== reporter) continue;
      const d = Math.abs(row.srcTs - ts);
      if (d === 0) return asReceipt(row, current);
      if (d < distance || (d === distance && (!best || row.seq > best.seq))) {
        distance = d;
        best = row;
      }
    }
    // Keep archived and pre-upgrade comparisons readable until their existing expiry.
    if (ts - distance > Math.max(legacyUntil, archivedThrough)) return best && asReceipt(best, current);
    const old = legacy.nearestObservation(market, reporter, ts, distance, pin && !best);
    if (old && (!best || Math.abs(old.srcTs - ts) < distance ||
        (Math.abs(old.srcTs - ts) === distance && old.seq > best.seq))) {
      const matched = pin && old.id == null ? legacy.nearestObservation(market, reporter, ts, distance, true) : old;
      if (!matched) return matched;
      if (current?.span === matched.id && later(current, matched)) return historical(matched);
      if (matched.firstTs !== undefined && fields.slice(3).some(name => matched[name] != null)) {
        for (const newer of rawRows(market, matched.srcTs + 1, matched.firstTs + OBS_SPAN_MS)) {
          if (newer.span === matched.id) return historical(matched);
        }
      }
      return matched;
    }
    return best && asReceipt(best, current);
  }

  function insertObservations(rows, onAccepted) {
    prepareIngest();
    return transaction(() => {
      const saved = state.get();
      const { obsFrom } = saved;
      archivedThrough = Math.max(archivedThrough, saved.archivedThrough);
      const stamp = clock(), initial = seq;
      const markets = new Set(), reports = new Map();
      onRollback(() => { seq = initial; });
      for (const input of rows) {
        const { market, reporter, srcTs } = input;
        if (integer(srcTs, 'srcTs') < obsFrom) continue;
        if (typeof reporter !== 'string') throw new TypeError('Expected a reporter');
        if (!markets.has(market)) {
          if (!knownMarket.get(market)) throw new Error('Unknown observation market ' + market);
          markets.add(market);
        }
        const row = { market, reporter, srcTs, at: integer(input.at ?? stamp, 'at'), seq: seq + 1 };
        for (const name of fields) row[name] = name !== 'price' && input[name] == null ? null : decimal(input[name], name);
        // A row older than one span can neither share this row's span nor equal its time.
        const old = recentPair(market, reporter, srcTs - OBS_SPAN_MS) ??
          (srcTs <= legacyUntil ? legacy.latestObservation(market, reporter) : undefined);
        if (old?.srcTs === srcTs) continue;
        if ((srcTs < (old?.srcTs ?? 0) || srcTs <= archivedThrough) &&
            nearestObservation(market, reporter, srcTs, 0)) continue;
        let delta;
        if (old && srcTs > old.srcTs && srcTs - old.firstTs < OBS_SPAN_MS &&
            Math.abs(row.at - old.at) < Number.MAX_SAFE_INTEGER / 2 - OBS_SPAN_MS) {
          delta = previousTick(old, row, quoteFields);
        }
        if (delta && (old.bytes ?? 0) + delta.length <= BLOCK_BYTES) {
          row.span = old.span ?? old.id;
          row.firstTs = old.firstTs;
          row.bytes = (old.bytes ?? 0) + delta.length;
        } else {
          row.span = -row.seq;
          row.firstTs = srcTs;
          row.bytes = 0;
        }
        const bytes = 96 + 3 * (market.length + reporter.length + fields.reduce((n, name) => n + (row[name]?.length ?? 0), 0));
        if (unsealed.length >= MAX_PENDING_RECEIPTS || unsealedBytes + bytes > 16 * 1024 ** 2) {
          throw new RangeError('Pending raw evidence is full');
        }
        seq++;
        unsealed.push(row);
        unsealedBytes += bytes;
        let list = pending.get(market);
        if (!list) pending.set(market, list = []);
        list.push(row);
        onRollback(() => {
          unsealed.pop();
          unsealedBytes -= bytes;
          list.pop();
          if (!list.length) pending.delete(market);
        });
        noteMarket(row, true);
        if (later(row, old)) remember(row, true);
        let times = reports.get(reporter);
        if (!times) reports.set(reporter, times = new Map());
        times.set(row.at, (times.get(row.at) ?? 0) + 1);
        onAccepted?.(receipt(row));
      }
      for (const [reporter, times] of reports) {
        const combined = new Map(pendingReports.get(reporter)?.times);
        for (const [at, count] of times) combined.set(at, (combined.get(at) ?? 0) + count);
        let last = pendingReports.get(reporter)?.last ?? 0;
        for (const at of times.keys()) last = Math.max(last, at);
        pendingReports.set(reporter, { reporter, times: combined, last });
      }
      if (seq !== initial) seqWrite.set(1, seq);
      return seq - initial;
    });
  }

  function* latestQuotes() {
    if (capped) {
      const since = clock() - DAY;
      for (const { row: raw } of allRetired.iterate(since)) {
        const row = JSON.parse(raw);
        if (row.seq > (resets.get(row.market) ?? -1)) yield receipt(row);
      }
      for (const row of files.rows({ from: since })) {
        if (row.srcTs >= since && row.seq > (resets.get(row.market) ?? -1)) yield receipt(row);
      }
      for (const rows of pending.values()) {
        for (const row of rows) if (row.seq > (resets.get(row.market) ?? -1)) yield receipt(row);
      }
      return;
    }
    for (const rows of latest.values()) {
      for (const row of rows.values()) if (row.seq > (resets.get(row.market) ?? -1)) yield receipt(row);
    }
  }

  function clearLatest(market) {
    const old = resets.get(market);
    if ((marketHeads.get(market)?.seq ?? -1) <= (old ?? -1)) return;
    const stamp = clock();
    resets.set(market, seq);
    onRollback(() => old === undefined ? resets.delete(market) : resets.set(market, old));
    saveReset.run(market, seq, stamp);
    reserve.run(seq);
  }

  function expireBatch(cutoff, budget, now) {
    floor = Math.max(floor, cutoff);
    // Commit the surviving latest rows before unlinking their raw segments. A crash
    // between these operations can leave an extra copy with the same receipt ID.
    const batch = files.expireBatch(cutoff - 30_000, budget, (rows, pressure) => transaction(() => {
      function* preserve() {
        for (const row of rows) {
          const current = latest.get(row.market)?.get(row.reporter);
          if (row.srcTs >= now - DAY && (capped || current?.seq === row.seq)) {
            saveRetired.run(row.market, row.reporter, row.srcTs, JSON.stringify(row));
          }
          yield row;
        }
      }
      if (pressure) comparisonHistory(writer).preserveReceipts(preserve(), cutoff - 30_000);
      else for (const _row of preserve()) {}
    }));
    archivedThrough = state.get().archivedThrough;
    return batch;
  }

  function* expireMetadata(now) {
    const cutoff = now - DAY;
    let after = { market: '', reporter: '' }, rows;
    do {
      rows = retiredPage.all(after.market, after.reporter);
      const expired = rows.filter(row => row.srcTs < cutoff);
      if (expired.length) transaction(() => {
        for (const row of expired) expireRetired.run(row.market, row.reporter);
      });
      after = rows.at(-1);
      yield;
    } while (rows.length === 512);
    let afterMarket = '';
    do {
      rows = resetPage.all(afterMarket);
      const expired = rows.filter(row => row.at < cutoff);
      if (expired.length) {
        transaction(() => { for (const row of expired) expireReset.run(row.market); });
        for (const row of expired) resets.delete(row.market);
      }
      afterMarket = rows.at(-1)?.market;
      yield;
    } while (rows.length === 512);
    let visited = 0;
    for (const [market, rows] of latest) {
      for (const [reporter, row] of rows) {
        if (row.srcTs < cutoff) {
          rows.delete(reporter);
          latestKeys.delete(pair(market, reporter));
        }
        if (++visited % 512 === 0) yield;
      }
      if (!rows.size && latest.get(market) === rows) latest.delete(market);
    }
    for (const [market, head] of marketHeads) {
      if (head.srcTs < cutoff) marketHeads.delete(market);
      if (++visited % 512 === 0) yield;
    }
  }

  function observations({ market, ...options }) {
    const [from, to] = timeRange(options), [limit, offset] = page(options);
    const wasChecked = evidence.comparisons?.checked(market, from, to);
    const spans = new Map();
    function add(span, row, checked) {
      let rows = spans.get(span);
      if (!rows) spans.set(span, rows = []);
      rows.push({ row, checked });
    }
    const segmentFrom = Math.max(from, floor - 30_000);
    const newest = new Map();
    const rawSequences = new Set();
    for (const row of rawRows(market, segmentFrom, Math.min(Number.MAX_SAFE_INTEGER, to + OBS_SPAN_MS))) {
      rawSequences.add(row.seq);
      if (later(row, newest.get(row.span))) newest.set(row.span, row);
      if (row.srcTs < to) add(row.span, row, wasChecked?.(row.seq));
    }
    for (const row of latestByMarket(market) ?? []) {
      if (later(row, newest.get(row.span))) newest.set(row.span, row);
      if (row.srcTs >= from && row.srcTs < to && !rawSequences.has(row.seq)) add(row.span, row, wasChecked?.(row.seq));
    }
    for (const { head, rows, checked } of legacy.receiptRows(market, from, to)) {
      for (const row of rows) {
        if (row.srcTs < from) break;
        if (row.srcTs < to) add(head.id, row, checked(row));
      }
    }
    const found = new Map();
    for (const [id, rows] of spans) {
      rows.sort((a, b) => b.row.srcTs - a.row.srcTs || b.row.seq - a.row.seq);
      let newer;
      for (const { row, checked } of rows) {
        if (!newer || !sameQuote(row, newer) || checked) {
          const { firstTs, seq, ordinal, archive, archiveOffset, archiveLength, span, bytes, ...data } = row;
          if (newest.has(id) && seq !== newest.get(id).seq) {
            data.priceUsd = data.baseVol24h = data.quoteVol24hUsd = null;
          }
          found.set(seq, { ...data, id, seq, priceReal: Number(data.price) });
        }
        newer = row;
      }
    }
    return [...found.values()].sort((a, b) => a.srcTs - b.srcTs || a.seq - b.seq).slice(offset, offset + limit)
      .map(({ seq, ...row }) => row);
  }

  const evidence = {
    insertObservations, nearestObservation, latestQuotes, clearLatest, rawRows, observations, expireBatch, expireMetadata, prepareIngest,
    close: () => files.close(),
    latestByMarket,
    reserveSequence: seq => reserve.run(seq),
    *recoverActivity(record) {
      if (!recovered.size) return;
      const assets = writer.prepare('SELECT base,quote FROM markets WHERE id=?');
      const known = writer.prepare('SELECT 1 FROM assets WHERE id=?');
      let n = 0;
      for (const [market, at] of recovered) {
        if (++n % 512 === 0) yield;
        const row = assets.get(market);
        if (!row) continue;
        for (const asset of [row.base, row.quote]) if (known.get(asset)) record(asset, at);
      }
      recovered.clear();
    },
    *pendingReporters(since) {
      for (const { reporter, last } of pendingReports.values()) if (last >= since) yield { reporter, at: last };
    },
    get bytes() { return files.bytes; },
    reportsSince(reporter, cutoff) {
      let n = legacy.reportsSince(reporter, cutoff);
      for (const [at, count] of pendingReports.get(reporter)?.times ?? []) if (at >= cutoff) n += count;
      return n;
    },
  };
  return evidence;
}
