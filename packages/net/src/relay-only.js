import Hyperswarm from 'hyperswarm';
import BlindRelay from '../vendor/intercom-blind-relay/index.js';
import { loadOrCreateSwarmKeyPair } from './keys.js';
import { homeRouterOptions } from './home-router.js';

/**
 * A blind relay without a Gator node: no store, no channels, no market data. It keeps the data directory's
 * Hyperswarm key, so clients that list the relay key (release list or root settings) reach it unchanged.
 * Any Intercom app with the blind relay client (Gator, Rocket) can pair through it; it forwards ciphertext only.
 * @param {{dataDir: string, limits?: object, swarmKeyPair?: object, homeRouter?: boolean,
 * createSwarm?: (keyPair: object, options: object) => Hyperswarm}} options
 */
export async function startRelayOnly({ dataDir, limits = {}, swarmKeyPair, homeRouter = false,
  createSwarm = (_keyPair, options) => new Hyperswarm(options) }) {
  const keyPair = swarmKeyPair ?? loadOrCreateSwarmKeyPair(dataDir);
  const swarm = createSwarm(keyPair, homeRouterOptions({ keyPair }, homeRouter));
  const relay = new BlindRelay({ swarm }, { ...limits, serve: true, relays: [] });
  try {
    await relay.start();
    await swarm.listen();
  } catch (error) {
    await relay.stop().catch(() => {});
    await swarm.destroy().catch(() => {});
    throw error;
  }
  let closed = null;
  return {
    key: keyPair.publicKey.toString('hex'),
    swarm,
    stats: () => ({ ...relay.stats(), connections: swarm.connections.size }),
    close: () => closed ??= relay.stop().finally(() => swarm.destroy()),
  };
}
