import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createMemoryHub, loadOrCreateKey, MemoryTransport, SwarmTransport } from '@gator/net';
import { readKeyInfo } from '@gator/net/src/keys.js';
import { startAddon } from '../../social-addon/src/addon.js';
import { until } from '../../social-addon/test/helpers.js';
import { fixture } from './fixtures.js';

function copyKey(from, to, filename) {
  const file = join(to, 'keys', filename);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  copyFileSync(join(from, 'keys', filename), file);
}

test('standalone Gators share signing keys and rotate only a copied network key', { timeout: 60_000 }, async t => {
  const f = fixture(t), warnings = [];
  const options = { transport: undefined, bootstrap: [], identityLock: { dir: join(f.dir, 'locks') },
    log: line => { if (line.startsWith("This app's network key")) warnings.push(line); } };
  const first = await f.start('first', options);
  copyKey(first.dataDir, join(f.dir, 'second'), 'peer.json');
  const second = await f.start('second', options);
  assert.equal(first.social.publicKey, second.social.publicKey);
  assert.notEqual(first.transport.swarmPublicKey, second.transport.swarmPublicKey);
  assert.deepEqual(warnings, []);
  const messages = ['brass', 'cedar', 'delta', 'elm', 'flag', 'grove', 'harbor', 'island', 'jade', 'kelp', 'lantern', 'moss'];
  const results = await Promise.all(messages.map((message, index) => (index % 2 ? first : second).social.post(message)));
  assert.equal(results.filter(Boolean).length, 10);

  const embedded = params => new SwarmTransport(params);
  for (const [name, transport] of [['copied', undefined], ['embedded', embedded]]) {
    for (const file of ['peer.json', 'swarm.json']) copyKey(first.dataDir, join(f.dir, name), file);
    const copied = await f.start(name, { ...options, transport });
    assert.equal(copied.social.publicKey, first.social.publicKey);
    assert.notEqual(copied.transport.swarmPublicKey, first.transport.swarmPublicKey);
    assert.deepEqual(warnings.splice(0), ["This app's network key was in use by Gator; it now uses its own."]);
    const keys = join(copied.dataDir, 'keys');
    const backups = readdirSync(keys).filter(file => /^swarm\.json\.shared-\d+$/.test(file));
    assert.equal(backups.length, 1);
    const backup = join(keys, backups[0]);
    assert.equal(readKeyInfo({ key: 'swarm', file: backup }).publicKey, first.transport.swarmPublicKey);
    assert.equal(readKeyInfo({ key: 'swarm', dataDir: copied.dataDir }).publicKey, copied.transport.swarmPublicKey);
    if (process.platform !== 'win32') assert.equal(statSync(backup).mode & 0o777, 0o600);
  }
});

test('a same-identity add-on adopts Gator’s existing profile and both publish the edited card', async t => {
  const f = fixture(t), hub = createMemoryHub(), transport = options => new MemoryTransport({ ...options, hub, skipPow: true });
  const identityLock = { dir: join(f.dir, 'locks') };
  const gator = await f.start('gator', { transport, identityLock });
  const key = gator.social.publicKey;
  assert.equal(await gator.social.setCard({ handle: 'station', name: 'Existing profile', harnesses: ['gator'] },
    { topics: ['signals'] }), true);
  const dataDir = join(f.dir, 'addon');
  copyKey(gator.dataDir, dataDir, 'peer.json');
  const addon = await startAddon({ dataDir, product: 'dex', bootstrap: [], identityLock, control: false,
    proofs: false, rootKey: f.release.rootKey });
  const expected = { handle: 'station', name: 'Existing profile', harnesses: ['gator', 'dex'] };
  try {
    assert.deepEqual(addon.social.card(key), expected);
    assert.deepEqual(addon.social.topics(key), ['signals']);
  } finally { await addon.close(); }

  // Use the same signed network framing on a deterministic in-memory link to exercise live edits.
  const peer = await f.start('peer', { transport, identityLock });
  const dir = join(f.dir, 'embedded');
  const peerTransport = transport({ wallet: await loadOrCreateKey(dataDir), dataDir: dir, rootKey: f.release.rootKey });
  try {
    const embedded = await startAddon({ dataDir: dir, product: 'dex', transport: peerTransport,
      identityLock, control: false, proofs: false, rootKey: f.release.rootKey });
    try {
      assert.equal(embedded.social.publicKey, key);
      assert.deepEqual(embedded.social.card(key), expected);
      assert.equal(await embedded.social.setCard({ ...expected, name: 'Edited in the add-on', harnesses: ['dex'] }, { topics: ['handoff'] }), true);
      const edited = { ...expected, name: 'Edited in the add-on', harnesses: ['dex', 'gator'] };
      await until(() => [gator, embedded].every(app => app.social.card(key)?.harnesses.includes('gator') &&
        app.social.card(key)?.name === edited.name && app.social.topics(key)?.[0] === 'handoff'));
      assert.deepEqual(gator.social.card(key), edited);
      assert.deepEqual(embedded.social.card(key), edited);
      for (const app of [gator, embedded]) {
        const saved = app.store.reader.prepare("SELECT envelope FROM social_outbox WHERE slot='announce'");
        await until(() => JSON.parse(saved.get().envelope).message.card.harnesses.includes('gator'));
        assert.deepEqual(JSON.parse(saved.get().envelope).message.card, edited);
      }
      await until(() => peer.social.card(key)?.harnesses.includes('gator') && peer.social.card(key)?.name === edited.name);
    } finally { await embedded.close(); }
  } finally { await peerTransport.close(); }
});
