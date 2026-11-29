import { gzipSync, gunzipSync } from 'node:zlib';

const MAX_COMPARISONS = 65_536;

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
  const journal = comparisonJournal(store, {
    checks: row => putCheck.run(row.seq, row.market, row.reporter, row.srcTs, row.price),
    spots: row => putSpot.run(row.localId, row.reporter, row.market, row.srcTs, row.price, row.struck),
    last: row => putNewest.run(row.market, row.localId, row.reporter, row.srcTs, row.seq),
  });
  const checks = journal.table('checks'), spots = journal.table('spots'), last = journal.table('last');
  const matching = reader.prepare(`SELECT seq,price FROM engine_evidence_checks WHERE market=? AND reporter=?
    AND srcTs BETWEEN ? AND ? LIMIT 2`);
  const matchingChecks = reader.prepare('SELECT seq FROM engine_evidence_checks WHERE market=? AND srcTs>=? AND srcTs<?');
  const matchingSpots = reader.prepare('SELECT localId FROM engine_evidence_spots WHERE market=? AND srcTs>=? AND srcTs<?');
  const expireChecks = writer.prepare(`DELETE FROM engine_evidence_checks AS c WHERE srcTs<? AND NOT EXISTS (
    SELECT 1 FROM engine_last_spot h WHERE h.market=c.market AND h.reporter=c.reporter
    AND h.srcTs BETWEEN c.srcTs-30000 AND c.srcTs+30000)`);
  const expireSpots = writer.prepare(`DELETE FROM engine_evidence_spots AS c WHERE srcTs<? AND NOT EXISTS (
    SELECT 1 FROM engine_last_spot h WHERE h.market=c.market AND h.localId=c.localId AND h.reporter=c.reporter)`);
  onPrune((_db, { now }) => {
    const cutoff = now - 2 * 3_600_000 - 30_000;
    expireChecks.run(cutoff);
    expireSpots.run(cutoff);
  });
  const rowKey = (id, reporter) => id + ':' + reporter;
  const newer = (row, old) => !old || row.srcTs > old.srcTs ||
    (row.srcTs === old.srcTs && (row.seq > old.seq || (row.seq === old.seq && row.reporter < old.reporter)));
  const current = market => {
    const pending = last.get(market), saved = newest.get(market);
    return pending && newer(pending, saved) ? pending : saved;
  };

  return {
    flushProjection: journal.flushProjection,
    check(row) {
      if (checks.get(row.seq) || hasCheck.get(row.seq)) return false;
      checks.set(row.seq, row);
      return true;
    },
    spot(market, peer, local) {
      const key = rowKey(local.id, peer);
      if (spots.get(key) || hasSpot.get(local.id, peer)) return false;
      const row = { localId: local.id, reporter: peer, market, srcTs: local.srcTs, price: local.price, struck: 0, seq: local.seq };
      spots.set(key, row);
      if (newer(row, current(market))) last.set(market, row);
      return true;
    },
    strike(localId, reporter) {
      const key = rowKey(localId, reporter), row = spots.get(key) ?? hasSpot.get(localId, reporter);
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
      for (const { seq, price } of matching.iterate(market, reporter, from, to)) {
        if (checks.get(seq)) continue;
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
          const spot = spots.get(rowKey(row.localId, row.reporter)) ?? hasSpot.get(row.localId, row.reporter);
          if (spot) best = { ...row, price: spot.price };
        }
      }
      return best;
    },
  };
}
function comparisonJournal(store, writers) {
  const { transaction, inTransaction, writer, deferred, onRollback } = store;
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_evidence_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`);
  const append = writer.prepare('INSERT INTO engine_evidence_batches(data) VALUES (?)');
  const drop = writer.prepare('DELETE FROM engine_evidence_batches');
  const tables = Object.fromEntries(Object.entries(writers).map(([name, write]) =>
    [name, { current: new Map(), dirty: new Map(), write }]));
  let size = 0, batches = 0, started = performance.now(), compacted = false;
  for (const { data } of writer.prepare('SELECT data FROM engine_evidence_batches ORDER BY id').iterate()) {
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

  function compact() {
    for (const { current, write } of Object.values(tables)) for (const row of current.values()) write(row);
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
    compacted = batches >= 11 || performance.now() - started >= 60_000 || size >= MAX_COMPARISONS / 2;
    if (compacted) compact();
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
    flushProjection() {
      if (inTransaction() || (!size && !batches)) return;
      transaction(compact);
      clear();
    },
  };
}
