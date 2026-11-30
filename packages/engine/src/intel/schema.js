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
  let pending = discoveryWrites.get(writer);
  if (!pending && store.deferred) {
    pending = store.deferred.group('market discoveries', write);
    discoveryWrites.set(writer, pending);
  }
  const graduated = reader.prepare('SELECT 1 FROM intel_graduated WHERE asset=?');
  const graduate = writer.prepare('INSERT OR IGNORE INTO intel_graduated(asset,at) VALUES (?,?)');
  return {
    load() {
      const rows = new Map(all.all().map(row => [row.market, row]));
      for (const row of pending?.values() ?? []) {
        if (row.message === undefined) rows.delete(row.market);
        else rows.set(row.market, row);
      }
      return [...rows.values()].sort((a, b) => a.firstSeen - b.firstSeen ||
        (a.market < b.market ? -1 : Number(a.market !== b.market)))
        .map(r => ({ ...r, message: JSON.parse(r.message), reporters: JSON.parse(r.reporters) }));
    },
    save(row, evicted) {
      store.transaction(() => {
        const update = { market: row.market, firstSeen: row.firstSeen,
          message: JSON.stringify(row.message), reporters: JSON.stringify([...row.reporters]) };
        if (pending) {
          if (evicted) pending.set(evicted, { market: evicted });
          pending.set(update.market, update);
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
