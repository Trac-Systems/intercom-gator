import { join } from 'node:path';
import { ensureIdentityLockDir } from './identity-lock.js';
import { isKey } from './policy.js';

/** Own sends need a reservation before transport delivery can echo them into the local feed stores. */
export function openSendLedger(dir, publicKey) {
  if (!isKey(publicKey)) throw new TypeError('Expected a signing public key');
  ensureIdentityLockDir(dir);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(dir, 'sends-' + publicKey + '.db'));
  try {
    db.exec(`PRAGMA busy_timeout=2500;
      CREATE TABLE IF NOT EXISTS sends (id INTEGER PRIMARY KEY AUTOINCREMENT, bucket TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS own_card (slot TEXT PRIMARY KEY, ts INTEGER NOT NULL, id TEXT NOT NULL, envelope TEXT NOT NULL)`);
    const prune = db.prepare('DELETE FROM sends WHERE at<=?');
    const count = db.prepare('SELECT count(*) AS n FROM sends WHERE bucket=?');
    const insert = db.prepare('INSERT INTO sends (bucket,at) VALUES (?,?)');
    const cancel = db.prepare('DELETE FROM sends WHERE id=?');
    const card = db.prepare(`INSERT INTO own_card VALUES (?,?,?,?)
      ON CONFLICT(slot) DO UPDATE SET ts=excluded.ts,id=excluded.id,envelope=excluded.envelope
      WHERE excluded.ts>own_card.ts OR (excluded.ts=own_card.ts AND excluded.id>own_card.id)`);
    const cards = db.prepare('SELECT envelope FROM own_card ORDER BY ts,id');
    return {
      rememberCard(envelope) {
        card.run(envelope.message.t, envelope.ts, envelope.id, JSON.stringify(envelope));
      },
      ownCards: () => cards.all().map(row => JSON.parse(row.envelope)),
      reserve(bucket, now, windowMs, rate) {
        db.exec('BEGIN IMMEDIATE');
        try {
          prune.run(now - windowMs);
          // The protocol caps each bucket, so the file reuses space for at most 640 recent reservations.
          const id = count.get(bucket).n < rate ? insert.run(bucket, now).lastInsertRowid : null;
          db.exec('COMMIT');
          return id === null ? null : () => cancel.run(id);
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
