import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import DHT from 'hyperdht';
import Hyperswarm from 'hyperswarm';
import createTestnet from 'hyperdht/testnet.js';
import BlindRelay from '../vendor/intercom-blind-relay/index.js';
import { startRelayOnly, loadOrCreateSwarmKeyPair } from '../src/index.js';
import { relayFaults } from './helpers/blind-relay-faults.js';

async function until(check) {
  const end = Date.now() + 15000;
  while (!check()) { assert.ok(Date.now() < end, 'relay did not settle'); await new Promise(resolve => setTimeout(resolve, 20)); }
}

test('relay-only mode keeps the data directory key and pairs an isolated peer with ciphertext only', { timeout: 60000 }, async t => {
  const net = await createTestnet(3, { host: '127.0.0.1' }), isolated = DHT.keyPair(), peers = [];
  const dir = mkdtempSync(join(import.meta.dirname, 'relay-only-'));
  let relay;
  t.after(async () => {
    for (const p of peers) { await p.blindRelay.stop(); await p.swarm.destroy(); }
    await relay?.close();
    await net.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const expected = loadOrCreateSwarmKeyPair(dir).publicKey.toString('hex');
  const relayDht = net.createNode({ quickFirewall: false }); await relayDht.fullyBootstrapped();
  relay = await startRelayOnly({ dataDir: dir, limits: { relayTimeoutMs: 10000 },
    createSwarm: keyPair => new Hyperswarm({ dht: relayDht, keyPair }) });
  assert.equal(relay.key, expected, 'the relay keeps the existing network key');
  const audit = relayFaults({ swarm: relay.swarm }, isolated.publicKey.toString('hex'), { capture: true, markers: ['hello'] });
  for (const keyPair of [DHT.keyPair(), isolated]) {
    const dht = net.createNode({ quickFirewall: false }); await dht.fullyBootstrapped();
    const swarm = new Hyperswarm({ dht, keyPair, backoffs: [50, 100, 200], jitter: 0 });
    const p = { swarm, received: '' }; peers.push(p); await swarm.listen();
    swarm.on('connection', connection => connection.on('data', bytes => { p.received += bytes.toString(); }));
    relayFaults(p, isolated.publicKey.toString('hex'));
    p.blindRelay = new BlindRelay(p, { directTimeoutMs: 250, relayTimeoutMs: 10000 });
    await p.blindRelay.start();
    p.blindRelay.setRelays([relay.key]);
  }
  const [target, source] = peers;
  source.swarm.joinPeer(target.swarm.keyPair.publicKey);
  const link = () => [...source.swarm.connections].find(c => c.remotePublicKey.equals(target.swarm.keyPair.publicKey));
  await until(() => link() && relay.stats().active_pairs === 1);
  link().write('hello');
  await until(() => target.received === 'hello');
  assert.equal(relay.stats().serving, true);
  assert.ok(audit().ciphertextBytes > 0, 'the relay forwarded the link');
  assert.equal(audit().plaintextMatches, 0, 'the relay never saw plaintext');
});
