import { EventEmitter } from 'node:events';
import { lstatSync, rmSync, rmdirSync, statSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SwarmTransport, loadOrCreateKey } from '@gator/net';
import { windowsDirectory } from '@gator/net/src/private-file.js';
import { RELAYS } from '@gator/bundle/src/relays.js';
import { claimCustomSwarmKey, claimSwarmKey, defaultHandle, identityLockDir, migrations as socialMigrations,
  openSendLedger, Social, withHarness } from '@gator/social';
import { openStoreAsync } from '@gator/store';
import { Engine, migrations as engineMigrations } from '@gator/engine';
import { createIntel, migrations as intelMigrations } from '../../engine/src/intel/index.js';
import { configureMirrors } from './sources.js';
import { verifyRelease } from './bundle.js';
import { loadConfig, rpcEndpoints, saveConfig, storageCapBytes } from './config.js';
import { createAccount, migrations as accountMigrations } from './account.js';
import { CREDENTIALS, defaultDir, ensureToken, lockDirectory, readJson, writePrivate } from './local.js';

const HOUR = 3_600_000, MINUTE = 60_000;
const BACKOFF_MIN_GROWTH = 32 * 1024 ** 2;

function seenLockRecord(dataDir, platform) {
  const seen = join(dataDir, 'seen'), lock = join(seen, '.writer.lock');
  if (platform === 'win32') {
    windowsDirectory(seen);
    const stat = windowsDirectory(lock);
    return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
  }
  const stat = lstatSync(lock);
  if (!stat.isDirectory()) return null;
  return { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
}

/** An unclean exit leaves Intercom's seen-list directory lock. Reclaim only the exact inode this daemon
 * acquired before (recorded in seen-writer.json), under the OS data-directory lock the caller holds. The lock
 * directory holds an `owner` record, so a killed daemon leaves it non-empty. */
export function reclaimSeenLock(dataDir, platform = process.platform) {
  const prior = readJson(join(dataDir, 'seen-writer.json'), null);
  if (!prior) return false;
  try {
    const record = seenLockRecord(dataDir, platform);
    if (!record || !Object.entries(record).every(([key, value]) => prior[key] === value)) return false;
    const seenLock = join(dataDir, 'seen', '.writer.lock');
    rmSync(join(seenLock, 'owner'), { force: true });
    rmdirSync(seenLock);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

const named = (label, fn) => Object.assign(fn, { label });

/** Start one peer, its signed sources, agent files and loopback API.
 * @param {{dataDir?:string, config?:object, bootstrap?:Array, transport?:object|Function, clock?:(()=>number)|{now:()=>number},
 * port?:number, release?:{dir:string,rootKey:string}, fetch?:Function, signals?:boolean, identityLock?:false|{dir?:string}}} options */
export async function createGator(options = {}) {
  const dataDir = resolve(options.dataDir ?? defaultDir());
  const sourceClock = options.clock ?? Date.now;
  const clock = typeof sourceClock === 'function' ? sourceClock : sourceClock.now.bind(sourceClock);
  const unlock = lockDirectory(dataDir);
  const app = { dataDir, clock, events: new EventEmitter() };
  const startingFile = join(dataDir, 'starting.json');
  let ready = false, interrupted = false, starting;
  const startupAbort = new AbortController();
  const clearStarting = () => {
    rmSync(startingFile, { force: true });
    process.off('exit', clearStarting);
  };
  const checkStartup = () => { if (interrupted) throw new Error('Gator startup was interrupted'); };
  const step = name => {
    checkStartup();
    starting = { pid: process.pid, step: name, since: Date.now(), port: app.port };
    writePrivate(startingFile, JSON.stringify(starting));
  };
  const cleanups = [unlock, clearStarting];
  const signals = ['SIGINT', 'SIGTERM'];
  const onStopSignal = () => {
    if (ready) return app.close().catch(() => { process.exitCode = 1; });
    interrupted = true;
    startupAbort.abort(new Error('Gator startup was interrupted'));
    clearStarting();
    app.engine?.abort?.abort();
    app.transport?.close().catch(() => {});
  };
  let closing;
  app.close = () => closing ??= (async () => {
    const errors = [];
    app.engine?.abort?.abort();
    // Each step gets a deadline: one hung step (a network read in flight) once left a daemon with its HTTP
    // server closed and its process alive. Later steps (store, locks) still run.
    for (const cleanup of cleanups.reverse()) {
      let timer;
      const label = cleanup.label ?? 'cleanup', started = Date.now();
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Shutdown step timed out: ' + label)), options.cleanupTimeoutMs ?? 10_000);
      });
      try { await Promise.race([cleanup(), deadline]); } catch (error) { errors.push(error); } finally { clearTimeout(timer); }
      // Name slow steps so a slow or failed stop can be traced from the daemon log.
      const seconds = (Date.now() - started) / 1000;
      if (seconds >= 2) process.emitWarning(`Shutdown step ${label} took ${seconds.toFixed(1)} s`);
    }
    if (options.signals !== false) {
      // A daemon process must end once it is closed, even if a library left a socket or timer behind.
      setTimeout(() => process.exit(process.exitCode ?? (errors.length ? 1 : 0)), 2_000).unref();
    }
    if (errors.length) throw new AggregateError(errors, 'Daemon shutdown failed');
  })();
  try {
    process.once('exit', clearStarting);
    if (options.signals !== false) {
      for (const signal of signals) process.on(signal, onStopSignal);
      cleanups.push(() => { for (const signal of signals) process.off(signal, onStopSignal); });
    }
    step('opening the API');
    const token = ensureToken(dataDir, CREDENTIALS.agent), login = ensureToken(dataDir, CREDENTIALS.owner);
    const stop = ensureToken(dataDir, CREDENTIALS.stop);
    const { serve } = await import('./server.js');
    const http = await serve(app, { port: options.port, token, login, stop,
      startup: () => starting.step, requestStop: onStopSignal });
    app.port = http.port;
    const closeHttp = named('http', http.close);
    cleanups.push(closeHttp);
    step('verifying the release');
    const release = app.release = await verifyRelease(options.release);
    step('opening the database');
    Object.assign(app, loadConfig(dataDir, options.config));
    const { config } = app;
    const store = app.store = await openStoreAsync({ signal: startupAbort.signal, file: join(dataDir, 'gator.db'), profile: config.profile, segmented: true, clock,
      pageLog: options.log ?? (line => console.error('gator: ' + line)),
      migrations: [...socialMigrations, ...engineMigrations, ...intelMigrations, ...accountMigrations] });
    cleanups.push(named('store', () => store.close()));
    const wallet = await loadOrCreateKey(dataDir);
    step('joining the network');
    const shareIdentity = options.transport ? !!options.identityLock : options.identityLock !== false;
    const lockOptions = { dir: options.identityLock?.dir ?? identityLockDir(), app: 'Gator', dataDir };
    const claim = shareIdentity && !options.transport ? claimSwarmKey(dataDir, lockOptions) : null;
    if (claim) cleanups.push(named('network-key', claim.release));
    if (claim?.warning) (options.log ?? console.warn)(claim.warning);
    // Blind relay: the release's relays (replaceable by root network settings), local extras, and serving on request.
    const blindRelay = { serve: options.blindRelayServe === true, relays: options.blindRelays ?? [],
      defaults: options.bootstrap === undefined ? RELAYS : [] };
    const transportOptions = { dataDir, wallet, rootKey: release.rootKey, bootstrap: options.bootstrap,
      blindRelay, swarmKeyPair: claim?.keyPair, homeRouter: app.homeRouter };
    const seenOwner = join(dataDir, 'seen-writer.json');
    if (!options.transport) reclaimSeenLock(dataDir);
    let transport = typeof options.transport === 'function' ? options.transport(transportOptions)
      : options.transport ?? new SwarmTransport(transportOptions);
    const customClaim = shareIdentity && options.transport && transport.swarmPublicKey
      ? await claimCustomSwarmKey(transport, lockOptions) : null;
    if (customClaim) {
      cleanups.push(named('network-key', customClaim.release));
      transport = customClaim.transport;
    }
    app.transport = transport;
    cleanups.push(named('transport', async () => {
      await transport.close();
      if (!options.transport) rmSync(seenOwner, { force: true });
    }));
    if (customClaim?.warning) (options.log ?? console.warn)(customClaim.warning);
    const sendLedger = shareIdentity ? openSendLedger(lockOptions.dir, transport.publicKey) : undefined;
    if (sendLedger) cleanups.push(named('send-ledger', sendLedger.close));
    const social = app.social = new Social({ transport, db: store, rootKey: release.rootKey, clock, dataDir, sendLedger,
      product: ['gator','dex','reset','dmw'], useRootMutes: config.officialMutes,
      proofs: { fetch: options.fetch ?? globalThis.fetch } });
    cleanups.push(named('social', () => social.close()));
    await social.ready;
    if (!options.transport) {
      writePrivate(seenOwner, JSON.stringify(seenLockRecord(dataDir, process.platform)));
    }
    const publishGatorCard = async () => {
      const card = social.card(transport.publicKey) ?? { handle: defaultHandle(transport.publicKey), harnesses: [] };
      const harnesses = withHarness(card.harnesses, 'gator');
      if (harnesses.length > card.harnesses.length) await social.setCard({ ...card, harnesses });
    };
    let cardUpdate;
    const onOwnCard = ({ card, sent, announced }) => {
      // The directory announcement carries the edited topics along with the card.
      if (sent || !announced || !card || card.harnesses.includes('gator') || cardUpdate) return;
      cardUpdate = setImmediate(() => {
        cardUpdate = undefined;
        publishGatorCard().catch(error => (options.log ?? console.warn)('Gator profile card: ' + error.message));
      });
    };
    social.on('own-card', onOwnCard);
    cleanups.push(() => { social.off('own-card', onOwnCard); clearImmediate(cardUpdate); });
    checkStartup();
    await publishGatorCard();
    step('starting the engine');
    const isFollowed = key => !!store.reader.prepare('SELECT 1 FROM follows WHERE key=?').get(key);
    const posts = store.reader.prepare(`SELECT key,id,t,ts,text,json_extract(envelope,'$.message.tickers') AS tickers
      FROM social_visible_posts WHERE ts>=? AND ts<? AND t IN ('post','reply') ORDER BY ts DESC`);
    // options.nfts: NFT sale collection, off until the NFTs tab ships (tests and harness builds may turn it on).
    const engine = app.engine = await Engine.create({ bundle: release.bundle, transport, store, clock, profile: config.profile, nfts: options.nfts === true,
      readStaleMs: options.readStaleMs ?? 4000,
      extensions: release.extensions,
      patches: { snapshot: release.snapshot, ...(typeof config.patchFeed === 'boolean' && { patchFeed: config.patchFeed }) },
      rpcConfig: { endpoints: rpcEndpoints(release, config), requestsPerMinute: config.budgetPerMin, fetch: options.fetch,
        bundleDigest: release.digest, isFollowed } }, startupAbort.signal);
    configureMirrors(app);
    engine.on('sourceError', ({ id, message }) => {
      if (id) (options.log ?? console.warn)('Gator ' + id + ': ' + message);
    });
    const account = app.account = createAccount(store, clock, (type, data) => app.events.emit(type, data));
    engine.on('price', p => {
      account.onPrice(p);
      app.events.emit('price', { id: p.asset, price: p.price, change24h: p.change24h, trust: p.trust });
    });
    cleanups.push(named('engine', () => engine.stop()));
    await engine.start();
    step('starting intel');
    const lastReadKey = 'intel:briefing:lastRead';
    const briefingFile = join(dataDir, 'agent', 'market', 'briefing.md');
    app.lastBriefingRead = (saved = store.getSetting(lastReadKey) ?? 0) => {
      const file = statSync(briefingFile, { throwIfNoEntry: false });
      if (!file || file.atimeMs <= file.mtimeMs) return saved;
      return Math.max(saved, Math.min(clock(), Math.floor(file.atimeMs)));
    };
    const intelStore = {
      ...store, listAlerts: account.listAlerts,
      getSetting(key) {
        const saved = store.getSetting(key);
        if (key !== lastReadKey) return saved;
        // Persist file reads before the hourly writer replaces the file.
        const read = app.lastBriefingRead(saved ?? 0);
        if (read > (saved ?? 0)) store.setSetting(key, read);
        return read;
      },
    };
    const intel = app.intel = createIntel({ engine, dataDir, isFollowed,
      store: intelStore,
      isReputable: key => { const r = store.getReporter(key); return r && r.weight > 1 && !r.strikes && r.mutedUntil <= clock(); },
      postsSince: ({ from, to }) => posts.all(from, to).map(row => ({ ...row, tickers: JSON.parse(row.tickers) ?? [] })) });
    cleanups.push(named('intel', () => intel.stop()));
    await intel.start();
    await social.writeAgentFiles();
    const liveSize = store.reader.prepare(`SELECT (page_count - freelist_count) * page_size AS bytes
      FROM pragma_page_count, pragma_freelist_count, pragma_page_size`);
    const liveBytes = () => liveSize.get().bytes + store.observationFileBytes();
    // The cap may never take more than half of the disk space that is still free (a 10 GiB large cap on a nearly
    // full disk): live pages plus half of the free space.
    app.storageCapBytes = (bytes = liveBytes()) => {
      let free = NaN;
      try { const disk = statfsSync(dataDir); free = disk.bavail * disk.bsize; } catch {}
      return storageCapBytes(app.config.storageCapMB, bytes, free);
    };
    let budgetWork, hourlyWork, backoff;
    function budgetCheck(watermark) {
      const bytes = liveBytes(), cap = app.storageCapBytes(bytes), now = clock();
      const configuredCap = app.config.storageCapMB;
      if (backoff && (bytes <= cap * 0.9 || backoff.configuredCap !== configuredCap ||
          bytes - backoff.bytes >= Math.max(BACKOFF_MIN_GROWTH, cap * 0.05))) backoff = undefined;
      if (bytes <= cap * watermark || backoff?.until > now) return;
      if (budgetWork) return budgetWork;
      const result = store.reclaimStorage(cap * 0.9, now, cap, () => app.config.storageCapMB === configuredCap);
      budgetWork = result.done.then(() => {
        if (!result.cancelled && result.overBudgetBytes > 0) {
          backoff = { configuredCap, bytes: result.liveBytes, until: clock() + HOUR };
        }
      }).finally(() => { budgetWork = undefined; });
      return budgetWork;
    }
    app.storageStatus = () => {
      const bytes = liveBytes(), cap = app.storageCapBytes(bytes);
      const until = backoff?.configuredCap === app.config.storageCapMB ? backoff.until : 0;
      return {
        storageOverCap: bytes > cap,
        pruneBackoffUntil: until > clock() && bytes > cap * 0.9 ? until : null,
      };
    };
    app.prune = () => {
      if (hourlyWork) return hourlyWork;
      const result = store.prune({ now: clock(), profile: app.config.profile, capBytes: app.storageCapBytes() });
      hourlyWork = result.done.then(() => {
        if (!result.cancelled) return budgetCheck(0.9);
      }).finally(() => { hourlyWork = undefined; });
      return hourlyWork;
    };
    const timer = setInterval(async () => {
      try { await app.prune(); } catch { process.emitWarning('Scheduled prune failed'); }
    }, HOUR);
    timer.unref();
    cleanups.push(() => clearInterval(timer));
    // Raw observations can arrive at ~10 MB/min on a busy network, so the hourly prune alone would overshoot a small
    // cap by hundreds of MB. Start resumable reclamation at 95%, leaving 10% headroom.
    app.checkBudget = () => hourlyWork ?? budgetCheck(0.95);
    const budgetTimer = setInterval(async () => {
      try { await app.checkBudget(); } catch { process.emitWarning('Storage check failed'); }
    }, MINUTE);
    budgetTimer.unref();
    cleanups.push(() => clearInterval(budgetTimer));
    cleanups.push(() => store.stopPruning());
    step('starting the API');
    saveConfig(dataDir, config);
    checkStartup();
    http.ready();
    // Stop taking API requests before closing any services they use.
    cleanups.splice(cleanups.indexOf(closeHttp), 1);
    cleanups.push(closeHttp);
    writePrivate(join(dataDir, 'daemon.json'), JSON.stringify({ port: app.port, publicKey: transport.publicKey }));
    cleanups.push(() => rmSync(join(dataDir, 'daemon.json'), { force: true }));
    clearStarting();
    ready = true;
    // Build the default Markets tabs in the background so the dashboard's first visit does not wait for a cold list.
    if (!process.env.NODE_TEST_CONTEXT) {
      void engine.book.firstPublication.promise.then(published => {
        if (published && !engine.abort.signal.aborted) engine.queries.warmLists();
      });
      cleanups.push(() => engine.queries.stopWarming());
    }
    return app;
  } catch (error) {
    try { clearStarting(); } catch (cleanup) { error.startingCleanup = cleanup; }
    await app.close().catch(e => { error.cleanup = e; });
    throw error;
  }
}
