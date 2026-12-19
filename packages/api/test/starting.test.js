import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { MemoryTransport } from '@gator/net';
import { CREDENTIALS, readToken, writePrivate } from '../src/local.js';
import { fixture } from './fixtures.js';

const binary = fileURLToPath(new URL('../../../bin/gator.js', import.meta.url));
const status = promisify(execFile);

test('the startup marker is private, yields a successful CLI status, and disappears at readiness', async t => {
  const f = fixture(t), dataDir = join(f.dir, 'starting'), file = join(dataDir, 'starting.json');
  const joinBegun = Promise.withResolvers(), resume = Promise.withResolvers();
  const engineJoin = Promise.withResolvers(), resumeEngine = Promise.withResolvers();
  const startup = f.start('starting', {
    transport: options => {
      const transport = new MemoryTransport(options);
      const joinChannel = transport.join.bind(transport);
      transport.join = async (...args) => {
        joinBegun.resolve();
        await resume.promise;
        if (args[0] === 'gator/ctl') {
          engineJoin.resolve();
          await resumeEngine.promise;
        }
        return joinChannel(...args);
      };
      return transport;
    },
  });
  let port;
  const runStatus = async () => JSON.parse((await status(process.execPath, [binary, 'status', '--data', dataDir, ...(port ? ['--port', String(port)] : [])],
    { timeout: 10_000 })).stdout);
  try {
    await Promise.race([joinBegun.promise, startup]);
    const marker = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(marker.pid, process.pid);
    assert.equal(marker.step, 'joining the network');
    assert.ok(Number.isSafeInteger(marker.since) && marker.since <= Date.now());
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(join(dataDir, 'daemon.json')), false);
    const origin = 'http://127.0.0.1:' + marker.port;
    const pending = async step => {
      const response = await fetch(origin + '/api/v1/me', {
        headers: { Authorization: 'Bearer ' + readToken(dataDir, CREDENTIALS.agent) },
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'Gator is starting', starting: true, step });
    };
    await pending(marker.step);
    assert.equal((await fetch(origin)).status, 200);
    assert.deepEqual(await runStatus(), { running: false, starting: true, step: 'joining the network' });
    resume.resolve();
    await Promise.race([engineJoin.promise, startup]);
    await pending('starting the engine');
  } finally {
    resume.resolve();
    resumeEngine.resolve();
  }

  const app = await startup;
  assert.equal(existsSync(join(dataDir, 'daemon.json')), true);
  assert.equal(existsSync(file), false);
  writePrivate(file, JSON.stringify({ pid: process.pid, step: 'opening the database', since: Date.now() }));
  assert.equal((await runStatus()).running, true);
  port = app.port;
  await app.close();
  assert.equal(existsSync(file), false);

  writePrivate(file, JSON.stringify({ pid: 0x7fffffff, step: 'opening the database', since: Date.now() }));
  await assert.rejects(runStatus(), error => error.code === 1 && error.stderr.includes('Daemon unavailable'));
});

test('a startup failure clears the marker and releases the data directory', async t => {
  const f = fixture(t), dataDir = join(f.dir, 'failure'), file = join(dataDir, 'starting.json');
  await assert.rejects(f.start('failure', {
    transport() {
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).step, 'joining the network');
      throw new Error('test transport failed to start');
    },
  }), /test transport failed to start/);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(join(dataDir, 'daemon.json')), false);
  await f.start('failure');
});

test('exiting during startup removes the marker', { timeout: 10_000 }, async t => {
  const f = fixture(t), dataDir = join(f.dir, 'exit'), file = join(dataDir, 'starting.json');
  const appUrl = new URL('../src/app.js', import.meta.url).href;
  const code = `import { createGator } from ${JSON.stringify(appUrl)};
    import { MemoryTransport } from '@gator/net';
    await createGator({ ...JSON.parse(process.argv[1]), signals: false, transport: options => {
      const transport = new MemoryTransport(options);
      transport.join = async () => new Promise(() => {});
      process.on('message', () => process.exit(0));
      process.send('waiting');
      return transport;
    }});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, JSON.stringify({ dataDir, release: f.release, port: 0 })],
    { cwd: fileURLToPath(new URL('../../../', import.meta.url)), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await Promise.race([once(child, 'message'), exited.then(() => assert.fail('Gator exited before the startup phase'))]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, child.pid);
  child.send('exit');
  assert.deepEqual(await exited, [0, null]);
  assert.equal(existsSync(file), false);
});
