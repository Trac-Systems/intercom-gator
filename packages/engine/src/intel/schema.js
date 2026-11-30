import { gzipSync, gunzipSync } from 'node:zlib';
import { PROJECTION_COMPACT_MS } from '../../../store/src/deferred-writes.js';

/** Pass these migrations to the shared market store when enabling persistent intel. */
export const migrations = [{
  id: 'engine:intel-001',
  up(db) {
    db.exec(`
      CREATE TABLE intel_market_days (
        at INTEGER PRIMARY KEY, observedAt INTEGER NOT NULL, volumeUsd REAL NOT NULL, btcDominance REAL NOT NULL
      ) STRICT;
      CREATE TABLE intel_discoveries (
        market TEXT PRIMARY KEY, firstSeen INTEGER NOT NULL, message TEXT NOT NULL, reporters TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX intel_discoveries_time ON intel_discoveries(firstSeen,market);
      CREATE TABLE intel_graduated (
        asset TEXT PRIMARY KEY, at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
    `);
  },
}];

const discoveryWrites = new WeakMap();
const JOURNAL_ROWS = 32_768;

function discoveryJournal(store, legacy) {
  const { writer, deferred, onRollback } = store;
  writer.exec(`CREATE TABLE IF NOT EXISTS intel_discovery_batches (
    id INTEGER PRIMARY KEY, snapshot INTEGER NOT NULL, data BLOB NOT NULL
  ) STRICT`);
  const load = writer.prepare('SELECT snapshot,data FROM intel_discovery_batches ORDER BY id');
  const first = writer.prepare('SELECT snapshot FROM intel_discovery_batches ORDER BY id LIMIT 1');
  const append = writer.prepare('INSERT INTO intel_discovery_batches(snapshot,data) VALUES (?,?)');
  const clear = writer.prepare('DELETE FROM intel_discovery_batches');
  const saved = new Map(), pending = new Map();
  if (!first.get()?.snapshot) for (const row of legacy.iterate()) saved.set(row.market, row);

  function apply(rows, market, row) {
    if (row === null) rows.delete(market);
    else rows.set(market, row);
  }
  let journalRows = 0, started = performance.now(), keys;
  for (const { data } of load.iterate()) {
    const rows = JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 }));
    for (const [market, row] of rows) apply(saved, market, row);
    journalRows += rows.length;
  }

  function current() {
    const rows = new Map(saved);
    for (const [market, row] of pending) apply(rows, market, row);
    return rows;
  }
  function write(rows, snapshot) {
    let frame = [];
    for (const entry of rows) {
      frame.push(entry);
      if (frame.length === 128) {
        append.run(Number(snapshot), gzipSync(JSON.stringify(frame), { level: 1 }));
        frame = [];
        snapshot = false;
      }
    }
    if (frame.length || snapshot) append.run(Number(snapshot), gzipSync(JSON.stringify(frame), { level: 1 }));
  }

  let compacted = false;
  const queued = deferred.group('market discoveries', () => {
    if (!pending.size) return;
    compacted = journalRows + pending.size >= JOURNAL_ROWS || performance.now() - started >= PROJECTION_COMPACT_MS;
    onRollback(() => { compacted = false; });
    if (compacted) {
      clear.run();
      write(current(), true);
    } else write(pending, false);
  }, () => {
    for (const [market, row] of pending) {
      if (saved.has(market) !== (row !== null)) keys = undefined;
      apply(saved, market, row);
    }
    if (compacted) {
      journalRows = 0;
      started = performance.now();
      compacted = false;
    } else journalRows += pending.size;
    pending.clear();
  });
  const dexKeys = () => keys ??= [...saved.keys()].filter(market => market > 'dex:' && market < 'dex;').sort();
  return {
    current,
    hasPools: () => dexKeys().length > 0,
    stage(market, row) {
      const previous = pending.get(market);
      if (row === null && !saved.has(market)) pending.delete(market);
      else pending.set(market, row);
      onRollback(() => previous === undefined ? pending.delete(market) : pending.set(market, previous));
      if (!queued.get(1)) queued.set(1, true);
    },
    page(after) {
      const keys = dexKeys();
      let low = 0, high = keys.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (keys[mid] <= after) low = mid + 1;
        else high = mid;
      }
      return keys.slice(low, low + 32).map(market => saved.get(market));
    },
  };
}

/** Persist peer observations apart from the engine's locally resolved pool/market registry. */
export function discoveryState(store) {
  const { reader, writer } = store;
  const all = reader.prepare('SELECT * FROM intel_discoveries ORDER BY firstSeen, market');
  const insert = writer.prepare('INSERT INTO intel_discoveries VALUES (?,?,?,?) ON CONFLICT(market) DO NOTHING');
  const body = writer.prepare(`UPDATE intel_discoveries SET message=:message,reporters=:reporters
    WHERE market=:market AND (message,reporters) IS NOT (:message,:reporters)`);
  const seen = writer.prepare('UPDATE intel_discoveries SET firstSeen=:firstSeen WHERE market=:market AND firstSeen IS NOT :firstSeen');
  const remove = writer.prepare('DELETE FROM intel_discoveries WHERE market=?');
  const write = ({ market, firstSeen, message, reporters }) => {
    if (message === undefined) remove.run(market);
    else if (!insert.run(market, firstSeen, message, reporters).changes) {
      body.run({ message, reporters, market });
      seen.run({ firstSeen, market });
    }
  };
  let journal = discoveryWrites.get(writer);
  if (!journal && store.deferred) {
    journal = discoveryJournal(store, all);
    discoveryWrites.set(writer, journal);
  }
  const page = !journal && reader.prepare(`SELECT market,message,reporters FROM intel_discoveries
    WHERE market>? AND market<'dex;' ORDER BY market LIMIT 32`);
  const anyPool = !journal && reader.prepare("SELECT 1 FROM intel_discoveries WHERE market>'dex:' AND market<'dex;' LIMIT 1");
  const graduated = reader.prepare('SELECT 1 FROM intel_graduated WHERE asset=?');
  const graduate = writer.prepare('INSERT OR IGNORE INTO intel_graduated(asset,at) VALUES (?,?)');
  return {
    load() {
      const rows = journal ? [...journal.current().values()] : all.all();
      return rows.sort((a, b) => a.firstSeen - b.firstSeen ||
        (a.market < b.market ? -1 : Number(a.market !== b.market)))
        .map(r => ({ ...r, message: JSON.parse(r.message), reporters: JSON.parse(r.reporters) }));
    },
    page: after => journal ? journal.page(after) : page.all(after),
    hasPools: () => journal ? journal.hasPools() : !!anyPool.get(),
    save(row, evicted) {
      store.transaction(() => {
        const update = { market: row.market, firstSeen: row.firstSeen,
          message: JSON.stringify(row.message), reporters: JSON.stringify([...row.reporters]) };
        if (journal) {
          if (evicted) journal.stage(evicted, null);
          journal.stage(update.market, update);
        } else {
          if (evicted) remove.run(evicted);
          write(update);
        }
      });
    },
    graduated: asset => Boolean(graduated.get(asset)),
    graduate: (asset, at) => graduate.run(asset, at),
  };
}
