import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/index.js';
import { compactLegacyPages } from '../src/database.js';

test('a legacy 4 KiB store is rewritten once into 1 KiB pages with its data, including unflushed WAL frames', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gator-pages-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'gator.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`PRAGMA page_size = 4096; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE keep (id INTEGER PRIMARY KEY, v TEXT NOT NULL);`);
  const insert = legacy.prepare('INSERT INTO keep(v) VALUES (?)');
  for (let i = 0; i < 5000; i++) insert.run('row-' + i);
  // Leave committed frames in the WAL: the rewrite must include them.
  assert.ok(existsSync(file + '-wal'));
  legacy.close();
  const lines = [];
  assert.equal(compactLegacyPages(file, { log: line => lines.push(line) }), true);
  assert.equal(existsSync(file + '.pages-1k'), false);
  const after = new DatabaseSync(file);
  assert.equal(after.prepare('PRAGMA page_size').get().page_size, 1024);
  assert.equal(after.prepare('SELECT count(*) AS n FROM keep').get().n, 5000);
  assert.equal(after.prepare('SELECT v FROM keep WHERE id = 5000').get().v, 'row-4999');
  after.close();
  assert.match(lines.join('\n'), /Store rewritten/);
  assert.equal(compactLegacyPages(file), false, 'a 1 KiB store is left alone');
});

test('the segmented store open rewrites a legacy store and a leftover copy is removed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gator-pages-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'gator.db');
  const legacy = openStore({ file, profile: 'small' });
  legacy.upsertAsset({ id: 'gw:one', symbol: 'ONE', name: 'One' });
  legacy.close();
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare('PRAGMA page_size').get().page_size, 4096);
  raw.close();
  new DatabaseSync(file + '.pages-1k').close(); // an interrupted earlier run
  const store = openStore({ file, profile: 'small', segmented: true });
  try {
    assert.equal(store.reader.prepare('PRAGMA page_size').get().page_size, 1024);
    assert.equal(store.reader.prepare("SELECT symbol FROM assets WHERE id='gw:one'").get().symbol, 'ONE');
    assert.equal(existsSync(file + '.pages-1k'), false);
  } finally {
    // Close before the directory is removed (Windows refuses to delete an open database).
    store.close();
  }
});
