import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { openSendLedger } from '../src/send-ledger.js';

test('independent processes atomically reserve the same identity’s budget and expire old reservations', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = '32'.repeat(32);
  const moduleUrl = new URL('../src/send-ledger.js', import.meta.url).href;
  const code = `import { openSendLedger } from ${JSON.stringify(moduleUrl)};
    const ledger = openSendLedger(process.argv[1], process.argv[2]);
    process.once('message', () => {
      process.send(ledger.reserve('posts', 1000, 60_000, 1) !== null);
      ledger.close();
      process.disconnect();
    });
    process.send('ready');`;
  const start = () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, key],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    return { child, ready: once(child, 'message'), exited: once(child, 'exit') };
  };
  const workers = [start(), start()];
  assert.deepEqual((await Promise.all(workers.map(worker => worker.ready))).map(([value]) => value), ['ready', 'ready']);
  const answers = workers.map(({ child }) => once(child, 'message'));
  for (const { child } of workers) child.send('reserve');
  assert.deepEqual((await Promise.all(answers)).map(([value]) => value).sort(), [false, true]);
  assert.deepEqual(await Promise.all(workers.map(worker => worker.exited)), [[0, null], [0, null]]);

  const ledger = openSendLedger(dir, key);
  try {
    assert.equal(ledger.reserve('posts', 60_999, 60_000, 1), null);
    const cancel = ledger.reserve('posts', 61_000, 60_000, 1);
    assert.equal(typeof cancel, 'function');
    cancel();
    assert.equal(typeof ledger.reserve('posts', 61_000, 60_000, 1), 'function');
    assert.equal(typeof ledger.reserve('likes', 61_000, 60_000, 1), 'function');
  } finally { ledger.close(); }
});
