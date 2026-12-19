import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { serialize } from 'node:v8';
import DHT from 'hyperdht';
import Hyperswarm from 'hyperswarm';
import { homeRouterOptions } from '../src/home-router.js';
import { keyFromSeed, loadOrCreateSwarmKeyPair, startRelayOnly, SwarmTransport } from '../src/index.js';

const profile = { maxPeers: 32, maxParallel: 3, randomPunchInterval: Infinity, deferRandomPunch: true };

test('default and explicit off pass exactly the old daemon swarm options', t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'home-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wallet = keyFromSeed('12'.repeat(32)), { publicKey, secretKey } = loadOrCreateSwarmKeyPair(dir);
  for (const setting of [{}, { homeRouter: false }]) {
    for (const bootstrap of [undefined, []]) {
      const observed = new Error('captured options');
      assert.throws(() => new SwarmTransport({ dataDir: dir, wallet, bootstrap, ...setting,
        createSwarm: options => {
          assert.deepEqual(serialize(options), serialize({ keyPair: { publicKey, secretKey }, bootstrap }));
          throw observed;
        },
      }), observed);
    }
  }
});

test('home router mode clamps the limits and preserves smaller limits', () => {
  assert.deepEqual(homeRouterOptions({ maxPeers: 100, maxParallel: 10 }, true), profile);
  assert.deepEqual(homeRouterOptions({ maxPeers: 0, maxParallel: 1 }, true), {
    ...profile, maxPeers: 0, maxParallel: 1,
  });
});

test('the daemon and its replacement key construct profiled swarms without public bootstrap', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'home-router-'));
  const transports = [], swarms = [];
  t.after(async () => {
    try { for (const transport of transports) await transport.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const transport = new SwarmTransport({ dataDir: dir, wallet: keyFromSeed('34'.repeat(32)), bootstrap: [],
    homeRouter: true, createSwarm: options => {
      assert.deepEqual(options, { keyPair: options.keyPair, bootstrap: [], ...profile });
      const swarm = new Hyperswarm({ ...options, nodes: [] });
      swarms.push(swarm);
      return swarm;
    },
  });
  transports.push(transport);
  transports.push(transport.withSwarmKeyPair(DHT.keyPair()));
  for (const swarm of swarms) {
    assert.equal(swarm.maxPeers, 32);
    assert.equal(swarm.maxParallel, 3);
    assert.equal(swarm.dht._randomPunchInterval, Infinity);
    assert.equal(swarm.dht._deferRandomPunch, true);
  }
});

test('relay-only passes exactly the old options when off and the profile when enabled', async () => {
  const keyPair = DHT.keyPair();
  for (const homeRouter of [undefined, false, true]) {
    const observed = new Error('captured options');
    await assert.rejects(startRelayOnly({ swarmKeyPair: keyPair, homeRouter,
      createSwarm: (relayKeyPair, options) => {
        assert.equal(relayKeyPair, keyPair);
        assert.deepEqual(serialize(options), serialize(homeRouter ? { keyPair, ...profile } : { keyPair }));
        throw observed;
      },
    }), observed);
  }
});
