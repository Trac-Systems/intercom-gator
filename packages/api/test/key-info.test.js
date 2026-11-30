import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadOrCreateKey, loadOrCreateSwarmKeyPair, SwarmTransport } from '@gator/net';
import { fixture } from './fixtures.js';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../../../bin/gator.js', import.meta.url));
const keys = { signing: 'peer.json', swarm: 'swarm.json' };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gator-key-info-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const run = (...args) => exec(process.execPath, [bin, ...args], { timeout: 15_000 });
async function cli(...args) {
  const { stdout, stderr } = await run(...args);
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}

const infoArgs = (dataDir, key, ...options) => ['key', 'info', '--data', dataDir, '--key', key, ...options, '--json'];
const info = (...args) => cli(...infoArgs(...args));
function rejectsInfo(dataDir, key, error, ...options) {
  return assert.rejects(run(...infoArgs(dataDir, key, ...options)), { code: 1, stdout: '', stderr: error });
}

function assertPublic(result, publicKey) {
  assert.deepEqual(Object.keys(result).sort(), ['note', 'publicKey']);
  assert.match(result.publicKey, /^[a-f0-9]{64}$/);
  assert.equal(result.publicKey, publicKey);
  assert.ok(typeof result.note === 'string' && result.note.length);
}

test('key info reports the running node’s identities and leaves the key files intact', async t => {
  const app = await fixture(t).start('node', {
    transport: options => new SwarmTransport({ ...options, bootstrap: [], blindRelay: null }),
  });
  const dataDir = app.dataDir;
  const { key } = await cli('status', '--data', dataDir);
  const transport = app.transport;
  const expected = { signing: key, swarm: transport.swarmPublicKey };
  for (const [type, name] of Object.entries(keys)) {
    const path = join(dataDir, 'keys', name);
    const before = readFileSync(path);
    if (process.platform !== 'win32') chmodSync(path, 0o400);
    assertPublic(await info(dataDir, type), expected[type]);
    assert.ok(before.equals(readFileSync(path)), 'keystore contents are unchanged');
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o400);
  }
  assert.deepEqual(readdirSync(join(dataDir, 'keys')).sort(), ['peer.json', 'swarm.json']);
});

test('key info never initializes missing keys and only accepts matching candidate pairs', async t => {
  const dir = tempDir(t);
  const missing = join(dir, 'missing');
  const source = join(dir, 'source');
  const signing = await loadOrCreateKey(source);
  const swarm = loadOrCreateSwarmKeyPair(source);
  const expected = { signing: signing.publicKey.toString('hex'), swarm: swarm.publicKey.toString('hex') };
  const corrupt = join(dir, 'corrupt.json');
  writeFileSync(corrupt, '{"fixture-private-marker":', { mode: 0o600 });
  for (const [type, name] of Object.entries(keys)) {
    await rejectsInfo(missing, type, /Missing .* keystore/);
    const candidate = join(dir, name);
    copyFileSync(join(source, 'keys', name), candidate);
    if (process.platform !== 'win32') chmodSync(candidate, 0o400);
    const before = readFileSync(candidate);
    assertPublic(await info(missing, type, '--file', candidate), expected[type]);
    assert.ok(before.equals(readFileSync(candidate)), 'candidate contents are unchanged');
    if (process.platform !== 'win32') assert.equal(statSync(candidate).mode & 0o777, 0o400);
    const otherType = type === 'signing' ? 'swarm' : 'signing';
    const invalid = /^gator: Invalid (?:peer|swarm) keystore\r?\n$/;
    await rejectsInfo(missing, otherType, invalid, '--file', candidate);
    await rejectsInfo(missing, type, invalid, '--file', corrupt);
  }
  const mismatched = join(dir, 'mismatched.json');
  writeFileSync(mismatched, JSON.stringify({ publicKey: expected.signing, secretKey: swarm.secretKey.toString('hex') }),
    { mode: 0o600 });
  await rejectsInfo(missing, 'swarm', /Invalid swarm keystore/, '--file', mismatched);
  assert.deepEqual(readdirSync(dir).sort(), ['corrupt.json', 'mismatched.json', 'peer.json', 'source', 'swarm.json']);
});
