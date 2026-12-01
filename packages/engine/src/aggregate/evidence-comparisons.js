import { gzipSync, gunzipSync } from 'node:zlib';
import { PROJECTION_COMPACT_BATCHES, PROJECTION_COMPACT_MS } from '../../../store/src/deferred-writes.js';
import { pruneByKey } from '../../../store/src/prune-slices.js';
import { comparisonPacks } from './comparison-packs.js';

const MAX_COMPARISONS = 65_536;
const MAX_SPOT_MARKETS = 32_768;
const MAX_SPOT_FRAMES = 16;
const newer = (row, old) => !old || row.srcTs > old.srcTs ||
  (row.srcTs === old.srcTs && (row.seq > old.seq || (row.seq === old.seq && row.reporter < old.reporter)));

// Segment receipts have negative IDs (the negated sequence). Legacy spans keep
// their positive SQLite IDs and ordinal bitmaps throughout the upgrade window.
export function evidenceComparisons(store) {
  const { writer, reader, onPrune, evidence } = store;
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_evidence_checks (
    seq INTEGER PRIMARY KEY, market TEXT NOT NULL, reporter TEXT NOT NULL,
    srcTs INTEGER NOT NULL, price TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS engine_evidence_checks_pair
    ON engine_evidence_checks(market,reporter,srcTs);
  CREATE INDEX IF NOT EXISTS engine_evidence_checks_time ON engine_evidence_checks(srcTs);
  CREATE TABLE IF NOT EXISTS engine_evidence_spots (
    localId INTEGER NOT NULL, reporter TEXT NOT NULL, market TEXT NOT NULL, srcTs INTEGER NOT NULL,
    price TEXT NOT NULL, struck INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(localId,reporter)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS engine_evidence_spots_time ON engine_evidence_spots(srcTs);`);
  const hasCheck = writer.prepare('SELECT 1 FROM engine_evidence_checks WHERE seq=?');
  const putCheck = writer.prepare('INSERT OR IGNORE INTO engine_evidence_checks VALUES (?,?,?,?,?)');
  const hasSpot = writer.prepare('SELECT * FROM engine_evidence_spots WHERE localId=? AND reporter=?');
  const putSpot = writer.prepare(`INSERT INTO engine_evidence_spots VALUES (?,?,?,?,?,?)
    ON CONFLICT(localId,reporter) DO UPDATE SET struck=1 WHERE excluded.struck>struck`);
  const newest = writer.prepare('SELECT * FROM engine_last_spot WHERE market=?');
  const putNewest = writer.prepare(`INSERT INTO engine_last_spot VALUES (?,?,?,?,?) ON CONFLICT(market) DO UPDATE SET
    localId=excluded.localId,reporter=excluded.reporter,srcTs=excluded.srcTs,seq=excluded.seq
    WHERE (excluded.srcTs,excluded.seq)>(srcTs,seq)
      OR ((excluded.srcTs,excluded.seq)=(srcTs,seq) AND excluded.reporter<reporter)`);
  const writes = {
    checks: row => putCheck.run(row.seq, row.market, row.reporter, row.srcTs, row.price),
    spots: row => putSpot.run(row.localId, row.reporter, row.market, row.srcTs, row.price, row.struck),
    last: row => putNewest.run(row.market, row.localId, row.reporter, row.srcTs, row.seq),
  };
  const spotSnapshots = lastSpotSnapshots(store, writes.last);
  const protectedComparison = {
    checks(row) {
      const latest = current(row.market);
      return latest?.reporter === row.reporter && Math.abs(row.srcTs - latest.srcTs) <= 30_000;
    },
    spots(row) {
      const latest = current(row.market);
      return latest?.localId === row.localId && latest.reporter === row.reporter;
    },
  };
  writer.function('engine_keep_evidence_check', (market, reporter, srcTs) =>
    Number(protectedComparison.checks({ market, reporter, srcTs })));
  writer.function('engine_keep_evidence_spot', (market, reporter, localId) =>
    Number(protectedComparison.spots({ market, reporter, localId })));
  const packs = comparisonPacks(store, protectedComparison);
  const journal = comparisonJournal(store, writes, tables => {
    const checks = tables.checks.current.values(), spots = tables.spots.current.values();
    packs.append(
      Array.from(checks).filter(row => !hasCheck.get(row.seq)),
      Array.from(spots).filter(row => {
        const saved = hasSpot.get(row.localId, row.reporter);
        return !saved || saved.struck < row.struck;
      }),
    );
    spotSnapshots.save(tables.last.current.values());
  });
  const checks = journal.table('checks'), spots = journal.table('spots'), last = journal.table('last');
  const matching = reader.prepare(`SELECT seq,price,srcTs FROM engine_evidence_checks WHERE market=? AND reporter=?
    AND srcTs BETWEEN ? AND ? LIMIT 2`);
  const matchingChecks = reader.prepare('SELECT seq FROM engine_evidence_checks WHERE market=? AND srcTs>=? AND srcTs<?');
  const matchingSpots = reader.prepare('SELECT localId FROM engine_evidence_spots WHERE market=? AND srcTs>=? AND srcTs<?');
  onPrune(function* (db, { now }) {
    const cutoff = now - 2 * 3_600_000 - 30_000;
    yield* packs.expire(cutoff, writes);
    yield* pruneByKey(db, 'engine_evidence_checks', ['seq'],
      'srcTs<? AND NOT engine_keep_evidence_check(market,reporter,srcTs)', cutoff);
    yield* pruneByKey(db, 'engine_evidence_spots', ['localId', 'reporter'],
      'srcTs<? AND NOT engine_keep_evidence_spot(market,reporter,localId)', cutoff);
  });
  const rowKey = (id, reporter) => id + ':' + reporter;
  const current = market => {
    const pending = last.get(market), packed = spotSnapshots.get(market), saved = newest.get(market);
    const durable = packed && newer(packed, saved) ? packed : saved;
    return pending && newer(pending, durable) ? pending : durable;
  };
  function findSpot(market, localId, reporter, srcTs) {
    const saved = spots.get(rowKey(localId, reporter)) ?? hasSpot.get(localId, reporter);
    if (saved) return saved;
    for (const row of packs.scan('spots', market, srcTs, srcTs)) {
      if (row.localId === localId && row.reporter === reporter) return row;
    }
  }

  return {
    flushProjection(maxRows) {
      journal.flushProjection(maxRows);
      spotSnapshots.materialize(maxRows);
    },
    check(row) {
      if (checks.get(row.seq) || hasCheck.get(row.seq)) return false;
      for (const checked of packs.scan('checks', row.market, row.srcTs, row.srcTs)) {
        if (checked.seq === row.seq) return false;
      }
      checks.set(row.seq, row);
      return true;
    },
    spot(market, peer, local) {
      const key = rowKey(local.id, peer);
      if (findSpot(market, local.id, peer, local.srcTs)) return false;
      const row = { localId: local.id, reporter: peer, market, srcTs: local.srcTs, price: local.price, struck: 0, seq: local.seq };
      spots.set(key, row);
      if (newer(row, current(market))) last.set(market, row);
      return true;
    },
    strike(market, local, reporter) {
      const key = rowKey(local.id, reporter), row = findSpot(market, local.id, reporter, local.srcTs);
      if (!row || row.struck) return false;
      spots.set(key, { ...row, struck: 1 });
      return true;
    },
    // A strike, restored standing or forgiven strike must commit with its guards.
    // Ordinary comparison evidence is written with the rest of the next batch.
    persistGuards(peer, local) {
      if (peer.id < 0 || local.id < 0) evidence.reserveSequence(Math.max(peer.seq, local.seq));
      if (peer.id < 0) putCheck.run(peer.seq, peer.market, peer.reporter, peer.srcTs, peer.price);
      const spot = local.id < 0 && spots.get(rowKey(local.id, peer.reporter));
      if (spot) {
        putSpot.run(spot.localId, spot.reporter, spot.market, spot.srcTs, spot.price, spot.struck);
        putNewest.run(spot.market, spot.localId, spot.reporter, spot.srcTs, local.seq);
      }
    },
    checked(market, from, to) {
      const ids = new Set();
      const overlaps = row => row.market === market && row.srcTs >= from && row.srcTs < to;
      for (const row of checks.values()) if (overlaps(row)) ids.add(row.seq);
      for (const row of spots.values()) if (overlaps(row)) ids.add(-row.localId);
      for (const { seq } of matchingChecks.iterate(market, from, to)) ids.add(seq);
      for (const { localId } of matchingSpots.iterate(market, from, to)) ids.add(-localId);
      for (const { seq } of packs.scan('checks', market, from, to - 1)) ids.add(seq);
      for (const { localId } of packs.scan('spots', market, from, to - 1)) ids.add(-localId);
      return seq => ids.has(seq);
    },
    prices(market, reporter, from, to) {
      const result = [];
      for (const row of checks.values()) {
        if (row.market === market && row.reporter === reporter && row.srcTs >= from && row.srcTs <= to) {
          result.push(row.price);
          if (result.length === 2) return result;
        }
      }
      const rows = matching.all(market, reporter, from, to);
      for (const row of packs.scan('checks', market, from, to)) if (row.reporter === reporter) rows.push(row);
      rows.sort((a, b) => a.srcTs - b.srcTs || a.seq - b.seq);
      const seen = new Set();
      for (const { seq, price } of rows) {
        if (checks.get(seq) || seen.has(seq)) continue;
        seen.add(seq);
        result.push(price);
        if (result.length === 2) break;
      }
      return result;
    },
    latestSpot(markets) {
      let best;
      for (const market of markets) {
        const row = current(market);
        if (row?.localId < 0 && newer(row, best)) {
          const spot = findSpot(market, row.localId, row.reporter, row.srcTs);
          if (spot) best = { ...row, price: spot.price };
        }
      }
      return best;
    },
  };
}

// Keep ordinary latest-spot updates packed across comparison compactions.
// Standing and strike guards still write their required rows immediately.
function lastSpotSnapshots({ writer, transaction, inTransaction, onRollback }, write) {
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_last_spot_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`);
  const load = writer.prepare('SELECT id,data FROM engine_last_spot_batches ORDER BY id');
  const oldest = writer.prepare('SELECT id,data FROM engine_last_spot_batches ORDER BY id LIMIT 1');
  const append = writer.prepare('INSERT INTO engine_last_spot_batches(data) VALUES (?)');
  const drop = writer.prepare('DELETE FROM engine_last_spot_batches WHERE id=?');
  const clear = writer.prepare('DELETE FROM engine_last_spot_batches');
  const current = new Map();
  const decode = data => JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 }));
  let frames = 0;
  for (const { id, data } of load.iterate()) {
    for (const [market, localId, reporter, srcTs, seq] of decode(data)) {
      current.set(market, { row: { market, localId, reporter, srcTs, seq }, frame: id });
    }
    frames++;
  }
  const encoded = ({ market, localId, reporter, srcTs, seq }) => [market, localId, reporter, srcTs, seq];
  return {
    get: market => current.get(market)?.row,
    save(rows) {
      const added = [];
      for (const row of rows) {
        const { market } = row, prior = current.get(market);
        if (!newer(row, prior?.row)) continue;
        if (!prior && current.size >= MAX_SPOT_MARKETS) { write(row); continue; }
        const { localId, reporter, srcTs, seq } = row;
        current.set(market, { row: { market, localId, reporter, srcTs, seq }, frame: null });
        onRollback(() => prior ? current.set(market, prior) : current.delete(market));
        added.push(encoded(row));
      }
      if (!added.length) return;
      const previous = frames;
      onRollback(() => { frames = previous; });
      const { lastInsertRowid } = append.run(gzipSync(JSON.stringify(added), { level: 1 }));
      for (const [market] of added) current.get(market).frame = lastInsertRowid;
      if (++frames > MAX_SPOT_FRAMES) {
        const { id, data } = oldest.get();
        for (const [market] of decode(data)) {
          const entry = current.get(market);
          if (entry?.frame !== id) continue;
          write(entry.row);
          current.delete(market);
          onRollback(() => current.set(market, entry));
        }
        drop.run(id);
        frames--;
      }
    },
    materialize(maxRows = Infinity) {
      if (inTransaction() || !frames || current.size > maxRows) return;
      transaction(() => {
        for (const { row } of current.values()) write(row);
        clear.run();
      });
      current.clear();
      frames = 0;
    },
  };
}

function comparisonJournal(store, writers, pack) {
  const { transaction, inTransaction, writer, deferred, onRollback } = store;
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_evidence_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`);
  const append = writer.prepare('INSERT INTO engine_evidence_batches(data) VALUES (?)');
  const drop = writer.prepare('DELETE FROM engine_evidence_batches');
  const tables = Object.fromEntries(Object.entries(writers).map(([name, write]) =>
    [name, { current: new Map(), dirty: new Map(), write }]));
  let size = 0, batches = 0, started = performance.now(), compacted = false;
  const loadBatches = writer.prepare('SELECT data FROM engine_evidence_batches ORDER BY id');
  for (const { data } of loadBatches.iterate()) {
    const frame = JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 ** 2 }));
    for (const [name, entries] of Object.entries(frame)) {
      const { current } = tables[name];
      for (const [key, row] of entries) {
        if (!current.has(key)) size++;
        current.set(key, row);
      }
    }
    batches++;
  }

  function compact(archive) {
    if (archive) pack(tables);
    else for (const { current, write } of Object.values(tables)) for (const row of current.values()) write(row);
    drop.run();
  }
  function clear() {
    for (const { current, dirty } of Object.values(tables)) { current.clear(); dirty.clear(); }
    size = batches = 0;
    started = performance.now();
  }
  const queued = deferred.group('comparison evidence', () => {
    const rows = Object.values(tables);
    if (!rows.some(({ dirty }) => dirty.size)) return;
    compacted = batches >= PROJECTION_COMPACT_BATCHES || performance.now() - started >= PROJECTION_COMPACT_MS ||
      size >= MAX_COMPARISONS / 2;
    if (compacted) compact(true);
    else {
      const frame = Object.fromEntries(Object.entries(tables).map(([name, { dirty }]) => [name, [...dirty]]));
      append.run(gzipSync(JSON.stringify(frame), { level: 1 }));
    }
    onRollback(() => { compacted = false; });
  }, () => {
    if (compacted) { clear(); compacted = false; }
    else if (Object.values(tables).some(({ dirty }) => dirty.size)) {
      for (const { dirty } of Object.values(tables)) dirty.clear();
      batches++;
    }
  });

  function table(name) {
    const { current, dirty, write } = tables[name];
    return {
      get: key => current.get(key),
      values: () => current.values(),
      set(key, row) {
        const prior = current.get(key);
        if (!prior && size >= MAX_COMPARISONS) { write(row); return; }
        const wasDirty = dirty.get(key);
        if (!prior) size++;
        current.set(key, row);
        dirty.set(key, row);
        onRollback(() => {
          if (prior) current.set(key, prior);
          else { size--; current.delete(key); }
          if (wasDirty) dirty.set(key, wasDirty);
          else dirty.delete(key);
        });
        if (!queued.get(1)) queued.set(1, true);
      },
    };
  }

  return {
    table,
    flushProjection(maxRows = Infinity) {
      if (inTransaction() || size > maxRows || (!size && !batches)) return;
      transaction(() => compact(false));
      clear();
    },
  };
}
