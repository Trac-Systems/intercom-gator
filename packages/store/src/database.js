import { mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectProfile, limitsFor } from './profile.js';

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */
/** @typedef {ReturnType<typeof openDatabase>} StoreDatabase */

const iteratorStatement = Symbol('iterator statement');
function retainIteratorStatements(db) {
  if (!process.versions.node.startsWith('23.')) return;
  // Node 23 can finalize a statement while its iterator is still live.
  const prepare = db.prepare;
  db.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    const iterate = statement.iterate;
    statement.iterate = function (...args) {
      const rows = iterate.apply(this, args);
      rows[iteratorStatement] = this;
      return rows;
    };
    return statement;
  };
}

/** Run synchronous work on the single writer, nesting via savepoints.
 * @param {DatabaseSync} writer */
function transactions(writer) {
  const stack = [];
  function transaction(fn) {
    if (typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction') {
      throw new TypeError('Expected a synchronous transaction callback');
    }
    const savepoint = 'gator_tx_' + stack.length;
    const parent = stack.at(-1), undo = [];
    const nested = !!parent;
    writer.exec(nested ? 'SAVEPOINT ' + savepoint : 'BEGIN IMMEDIATE');
    stack.push(undo);
    try {
      const result = fn(writer);
      if (typeof result?.then === 'function') throw new TypeError('Transaction returned a promise');
      writer.exec(nested ? 'RELEASE ' + savepoint : 'COMMIT');
      if (parent) for (const restore of undo) parent.push(restore);
      return result;
    } catch (error) {
      try { writer.exec(nested ? 'ROLLBACK TO ' + savepoint + '; RELEASE ' + savepoint : 'ROLLBACK'); }
      finally { for (let i = undo.length - 1; i >= 0; i--) undo[i](); }
      throw error;
    } finally {
      stack.pop();
    }
  }
  return { transaction, inTransaction: () => stack.length !== 0, onRollback: fn => stack.at(-1)?.push(fn) };
}

/** @typedef {{id: string, up: (db: DatabaseSync) => void}} Migration */
function migrate(writer, transaction, migrations) {
  const ids = new Set();
  for (const { id, up } of migrations) {
    if (typeof id !== 'string' || !/^[\w@-]+[:./_-].+$/u.test(id) || typeof up !== 'function') {
      throw new TypeError('Expected a package-prefixed migration id and up(db)');
    }
    if (ids.has(id)) throw new Error('Duplicate migration id ' + id);
    ids.add(id);
  }
  writer.exec('CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, appliedAt INTEGER NOT NULL) STRICT');
  const applied = writer.prepare('SELECT 1 FROM meta WHERE id = ?');
  const remember = writer.prepare('INSERT INTO meta VALUES (?, ?)');
  for (const { id, up } of migrations) {
    transaction(() => {
      if (applied.get(id)) return;
      transaction(up);
      remember.run(id, Date.now());
    });
  }
}

// Price listings join on the asset key. The numeric secondary indexes never
// supply their order, but every snapshot update dirties those trees.
export function retirePriceIndexes(db) {
  const names = db.prepare(`SELECT name FROM sqlite_schema WHERE type='index'
    AND name IN ('prices_price','prices_movers','prices_cap','prices_volume','prices_trending')`).all();
  if (!names.length) return;
  const small = db.prepare('SELECT 1 FROM prices LIMIT 1 OFFSET 1024');
  // With secure_delete off, SQLite only changes the freelist and pointer maps
  // when releasing an index. Bound the tree walk, including on 4 KiB upgrades.
  const maxPages = db.prepare('PRAGMA secure_delete').get().secure_delete === 0 ? 16_384 : 256;
  const pages = db.prepare('PRAGMA module_list').all().some(row => row.name === 'dbstat') &&
    db.prepare(`SELECT count(*) AS n FROM (SELECT pgsize FROM dbstat WHERE name=? LIMIT ${maxPages + 1})`);
  const smallDatabase = !pages && db.prepare('PRAGMA page_count').get().page_count <= maxPages;
  for (const { name } of names) {
    if (pages ? pages.get(name).n <= maxPages : smallDatabase || !small.get()) db.exec(`DROP INDEX ${name}`);
  }
}

/** @param {{file: string, profile?: string, migrations?: Migration[]}} options
 *  @param {Migration[]} storeMigrations */
export function openDatabase({ file, profile, migrations = [], segmented = false }, storeMigrations) {
  if (typeof file !== 'string' || !file) throw new TypeError('Expected a database filename');
  // Private SQLite memory databases cannot share WAL snapshots across connections.
  const temporary = file === ':memory:' ? mkdtempSync(join(tmpdir(), 'gator-store-')) : null;
  if (temporary) file = join(temporary, 'gator.db');
  let writer, reader;
  function close() {
    reader?.close();
    reader = undefined;
    writer?.close();
    writer = undefined;
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }

  try {
    if (profile === undefined) {
      const disk = statfsSync(dirname(file));
      profile = detectProfile({
        totalMemBytes: totalmem(), cpus: availableParallelism(), freeDiskBytes: disk.bavail * disk.bsize,
      }).profile;
    }
    const limits = limitsFor(profile);
    // Profile-only commands do not load SQLite. On open, Node owns its warning stream.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    writer = new DatabaseSync(file);
    retainIteratorStatements(writer);
    // New daemons mostly write small, scattered source and projection rows.
    // Smaller pages reduce their WAL and checkpoint cost. Keep the page size
    // of existing stores so an upgrade never has to rewrite the database.
    if (segmented && statSync(file).size === 0) writer.exec('PRAGMA page_size = 1024');
    writer.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA auto_vacuum = INCREMENTAL');
    const { journal_mode } = writer.prepare('PRAGMA journal_mode = WAL').get();
    if (journal_mode !== 'wal') throw new Error('SQLite WAL mode is required');
    // Give overlapping ingest batches time to share a checkpoint. Keep the ordinary
    // checkpoint below the on-disk WAL retention limit and bound the writer page cache.
    // The segmented daemon has several coalesced journals writing to many of
    // the same pages. A larger checkpoint window lets more of those frames
    // collapse to one page write while keeping the cache and WAL bounded.
    const walLimit = (segmented ? 192 : 16) * 1024 ** 2;
    const { page_size: pageSize } = writer.prepare('PRAGMA page_size').get();
    const checkpointPages = Math.floor((walLimit - 32) / (pageSize + 24));
    writer.exec(`PRAGMA journal_size_limit = ${walLimit}; PRAGMA wal_autocheckpoint = ${checkpointPages};
      PRAGMA cache_size = -16384`);
    const tx = transactions(writer);
    // Apply the shared schema first. Packages supply dependent migrations in declaration order.
    migrate(writer, tx.transaction, [...storeMigrations, ...migrations]);
    // The daemon reader can maintain a bounded attached memory table. The URI
    // still opens the main database read-only, including with query_only off.
    reader = segmented ? new DatabaseSync(pathToFileURL(file).href + '?mode=ro') :
      new DatabaseSync(file, { readOnly: true });
    retainIteratorStatements(reader);
    reader.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA query_only = ON');
    return { writer, reader, profile, limits, ...tx, file, fileBytes: () => statSync(file).size, close };
  } catch (error) {
    close();
    throw error;
  }
}
