import { moveChain, validPool as validMovePool, validToken as validMoveToken } from '../sources/move/identity.js';
import { finishSteps, sortSlices } from '../../../store/src/work-slices.js';
import { MARKET_POLICY } from '../../../store/src/markets.js';
import { hintFactory } from '../sources/tron/events.js';
import { tronHex } from '../sources/tron/address.js';
import { familyToken } from '../sources/family-tokens.js';
import { EvmSource } from '../sources/evm.js';
import { formatUrl } from '../sources/http.js';
import { decimal } from '../obs/index.js';
import { RateLimited } from '../scheduler/index.js';
import { discoveryState } from './schema.js';
import { FUNDED_ADDED_POOL } from './add-token.js';
import { DAY, isAddress, isAsset, isKey, isTime, validMessage } from './values.js';

export const NEW_THRESHOLDS = Object.freeze({ liquidityUsd: 100_000, ageMs: DAY, trades: 100, reporters: 3 });
const boundedId = v => typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(v);
// TON jetton masters and NEAR accounts reach the New list only from this node's own readers (intel/index.js drops
// peer records for these chains); the wire asset pattern is unchanged.
function localAsset(asset) {
  const i = typeof asset === 'string' ? asset.indexOf(':') : -1;
  const family = i > 0 && familyToken(asset.slice(0, i));
  return !!family && asset.slice(i + 1) !== 'native' && family.valid(asset.slice(i + 1));
}

function identity(message) {
  if (message.t === 'listing') {
    if (!boundedId(message.exchange) || typeof message.symbol !== 'string' ||
        !/^[\w./:-]{1,64}$/.test(message.symbol) || !isTime(message.firstSeen)) return null;
    return 'cex:' + message.exchange + ':' + message.symbol;
  }
  const { pool, token0, token1, block, tx } = message;
  if (!boundedId(message.chain) || !(typeof message.dex === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,95}$/.test(message.dex)) || !boundedId(message.kind)) return null;
  const evm = isAddress(pool) || (typeof pool === 'string' && /^0x[\da-f]{64}$/i.test(pool));
  const family = familyToken(message.chain);
  if (family) {
    // Local reader discoveries only (intel drops these chains from peers): 0x market key, no creation receipt.
    if (!/^0x[\da-f]{64}$/.test(pool) || tx !== null || block !== null || !family.valid(token0) || !family.valid(token1) ||
        token0 === token1) return null;
  } else if (moveChain(message.chain)) {
    if (!validMovePool(message, true)) return null;
  } else if (message.chain === 'tron') {
    const seed = tx === null && block === null && tronHex(pool) && tronHex(token0) &&
      (tronHex(token1) || (message.kind === 'v1' && token1 === 'native')) && token0 !== token1;
    if (!seed && !hintFactory(message)) return null;
  } else if (evm) {
    if (!isTime(block) || typeof tx !== 'string' || ![token0, token1].every(t => isAddress(t) || t === 'native') || token0.toLowerCase() === token1.toLowerCase() ||
        !/^0x[\da-f]{64}$/i.test(tx)) return null;
  } else if (![pool, token0, token1].every(t => typeof t === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) ||
      token0 === token1 || (block !== null && !isTime(block)) ||
      (tx !== null && !(typeof tx === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(tx)))) return null;
  return 'dex:' + message.chain + ':' + (evm ? pool.toLowerCase() : pool);
}

/** resolveAssets maps a discovery to canonical asset IDs using the local registry. A listing
 * symbol alone cannot identify a token. metricsFor returns local liquidityUsd, cumulative trades
 * and optionally confirmed createdAt. getRisk supplies locally checked flags. */
export function createNewTokens({ thresholds = {}, resolveAssets, isKnownAsset = () => false,
  metricsFor = () => ({}), metricsSteps, poolSeen = () => undefined, getRisk = () => null, store, now = Date.now } = {}) {
  const limits = { ...NEW_THRESHOLDS, ...thresholds };
  for (const key of Object.keys(NEW_THRESHOLDS)) {
    if (!Number.isFinite(limits[key]) || limits[key] < 0) throw new TypeError('Invalid discovery threshold');
  }
  const state = store && discoveryState(store);
  const discoveries = new Map(), assets = new Map();
  let revision = 0;
  function attach(discovery) {
    let changed = false;
    const m = discovery.message;
    const fallback = m.t === 'pool' ? [m.token0, m.token1].map(a => m.chain + ':' + (isAddress(a) ? a.toLowerCase() : a)) : [];
    const identities = resolveAssets?.(m) ?? fallback;
    for (const asset of new Set(identities ?? [])) {
      const moveAsset = moveChain(m.chain) && typeof asset === 'string' && asset.startsWith(m.chain + ':') && validMoveToken(m.chain, asset.slice(m.chain.length + 1));
      if ((!isAsset(asset) && !moveAsset && !localAsset(asset)) || isKnownAsset(asset)) continue;
      if (!assets.has(asset)) {
        if (assets.size >= 8192) assets.delete(assets.keys().next().value);
        changed = true;
        assets.set(asset, { asset, firstSeen: discovery.firstSeen, reporters: new Set(), markets: new Set(), graduated: state?.graduated(asset) ?? false });
      }
      const row = assets.get(asset);
      if (discovery.firstSeen < row.firstSeen) { row.firstSeen = discovery.firstSeen; changed = true; }
      if (row.markets.size < 64 && !row.markets.has(discovery.market)) { row.markets.add(discovery.market); changed = true; }
      for (const key of discovery.reporters) {
        if (row.reporters.size < 128 && !row.reporters.has(key)) { row.reporters.add(key); changed = true; }
      }
    }
    return changed;
  }
  for (const saved of state?.load() ?? []) {
    const row = { ...saved, reporters: new Set(saved.reporters.filter(isKey)) };
    discoveries.set(row.market, row);
    attach(row);
  }
  function* measure(row, time, sliced) {
    if (!row || row.graduated || isKnownAsset(row.asset)) return;
    const metrics = (sliced && metricsSteps ? yield* metricsSteps(row.asset, time) : metricsFor(row.asset)) ?? {};
    const liquidityUsd = Number.isFinite(metrics.liquidityUsd) && metrics.liquidityUsd >= 0 ? metrics.liquidityUsd : null;
    const trades = Number.isSafeInteger(metrics.trades) && metrics.trades >= 0 ? metrics.trades : null;
    // Without a checked creation time, the pool's creation block estimates it (never later than first seen): a pool
    // a young node learns about late (history scans, other peers) showed its token as "0m" old.
    // Nor later than this node first saw any of its pools (rows stored before repeats were dated by the pool).
    const seen = isTime(metrics.poolSeen) ? Math.min(metrics.poolSeen, row.firstSeen) : row.firstSeen;
    const estimate = isTime(metrics.createdEstimate) ? Math.min(metrics.createdEstimate, seen) : seen;
    const createdAt = isTime(metrics.createdAt) && metrics.createdAt <= time ? metrics.createdAt : estimate;
    const ageMs = Math.max(0, time - createdAt), reporters = row.reporters.size;
    if (liquidityUsd !== null && trades !== null && liquidityUsd >= limits.liquidityUsd &&
        ageMs >= limits.ageMs && trades >= limits.trades && reporters >= limits.reporters) {
      state?.graduate(row.asset, time);
      row.graduated = true;
      revision++;
      return;
    }
    return { asset: row.asset, firstSeen: row.firstSeen, ageMs, liquidityUsd, trades, reporters,
      markets: [...row.markets], flags: { ...getRisk(row.asset)?.flags } };
  }
  function* listSteps(time = now(), sliced = true) {
    const rows = [];
    for (const asset of [...assets.keys()]) {
      const row = yield* measure(assets.get(asset), time, sliced);
      if (row) rows.push(row);
      if (sliced) yield;
    }
    const order = (a, b) => b.firstSeen - a.firstSeen || a.asset.localeCompare(b.asset);
    return sliced ? yield* sortSlices(rows, order) : rows.sort(order);
  }
  return {
    consume(channel, envelope, localFirstSeen) {
      const m = envelope?.message;
      if (!['pool', 'listing'].includes(m?.t) || !validMessage(channel, envelope, 'gator/new', m.t) || envelope.ts > now()) return false;
      const market = identity(m);
      if (!market || (m.t === 'listing' && m.firstSeen > envelope.ts)) return false;
      let row = discoveries.get(market), evicted;
      if (!row) {
        // A peer's pool this node has known for longer than the New window is not new. Peers repeat their records,
        // and a repeat arriving after this capped table evicted the pool came back dated now (11-22: ~1,000 Solana
        // repeats per 10 minutes listed long-established tokens as "0m", and 8,192 rows covered 70 minutes).
        // Local discoveries bring their own first sighting.
        const known = m.t === 'pool' && localFirstSeen === undefined ? poolSeen(market) : undefined;
        if (isTime(known) && known < now() - MARKET_POLICY.maxNewAge) return false;
        if (discoveries.size >= 8192) evicted = discoveries.keys().next().value;
        const { chain, pool, dex, kind, token0, token1, block, tx, exchange, symbol, firstSeen } = m;
        const message = m.t === 'pool' ? { v: 1, t: 'pool', chain, pool, dex, kind, token0, token1, block, tx } :
          { v: 1, t: 'listing', exchange, symbol, firstSeen };
        const observed = Math.min(isTime(localFirstSeen) && localFirstSeen <= now() ? localFirstSeen : now(),
          isTime(known) ? known : Infinity);
        row = { message, firstSeen: observed, market, reporters: new Set() };
      } else if (m.t === 'pool') {
        // Competing descriptions of the same pool are not corroboration.
        const original = row.message;
        const normalized = s => !moveChain(m.chain) && s?.startsWith('0x') ? s.toLowerCase() : s;
        if (['token0', 'token1'].some(k => normalized(m[k]) !== normalized(original[k])) ||
            ['dex', 'kind'].some(k => m[k] !== original[k])) return false;
        if (original.tx === null && localFirstSeen != null && ((m.chain === 'tron' && hintFactory(m)) || validMovePool(m))) {
          // A local factory scan can find the creation after a deterministic seed registered the pool.
          row = { ...row, message: { ...original, tx: m.tx, block: m.block },
            firstSeen: Math.min(row.firstSeen, localFirstSeen) };
          state?.save(row);
          discoveries.set(market, row);
        } else if (normalized(m.tx) !== normalized(original.tx) || m.block !== original.block) return false;
      }
      if (!row.reporters.has(envelope.from) && row.reporters.size < 128) {
        row = { ...row, reporters: new Set([...row.reporters, envelope.from]) };
        state?.save(row, evicted);
        if (evicted) discoveries.delete(evicted);
        discoveries.set(market, row);
      }
      if (attach(row)) revision++;
      return true;
    },
    /** Retry unresolved listing identities after the local registry changes. */
    reconcile() { for (const row of discoveries.values()) attach(row); revision++; },
    get revision() { return revision; },
    get(asset) { return finishSteps(measure(assets.get(asset), now(), false)); },
    list() { return finishSteps(listSteps(now(), false)); },
    listSteps,

  };
}

// The shared seeder plans all currency combinations for a catalog. Narrow each new pass
// before consuming its first page, so quote/quote probes never consume this token's turns.
class PlacementPoolSeeder extends EvmSource {
  nextProbes() {
    if (!this.plan) {
      super.nextProbes();
      const [asset] = this.registry.catalog.assets;
      this.plan.pairs = this.plan.pairs.filter(pair => pair.includes(asset.address));
    }
    return super.nextProbes();
  }
}

/** Run the normal factory/state seeder for one adopted token using a private cursor and public
 * RPCs. Its factory methods, liquidity checks, probe memo, budgets and price path stay shared. */
function placementEvmSource(engine, asset, update, cursor) {
  const { registry, store } = engine;
  const chain = registry.chains.get(asset.chain), cursorKey = 'engine-seed/' + chain.id;
  const scopedStore = { ...store,
    getSetting(key) { return key === cursorKey ? { next: cursor } : store.getSetting(key); },
    setSetting(key, value) {
      if (key !== cursorKey) return store.setSetting(key, value);
      cursor = value.next;
      update.run(cursor, value.wake, asset.id);
    },
  };
  // Rank limits select the ordinary catalog. This cursor already selected its one retained token.
  const assets = { get(id) {
    const token = registry.assets.get(id);
    return id === asset.id ? { ...token, rank: null } : token;
  } };
  return new PlacementPoolSeeder({ chain, store: scopedStore, clock: engine.clock, dex: engine.bundle.dex,
    rpc: engine.rpc.publicOnly, publish: rows => engine.publish(rows),
    registry: { assets, catalog: { assets: [asset] }, pool: (p, info) => registry.pool(p, info, true) },
  });
}

/** The signed directory is keyed by the mint. Only supported venues and pairs containing
 * the exact mint enter the normal Solana pool registry. State-only pools have no creation tx. */
async function seedSolana(engine, asset) {
  const { chain, address } = asset;
  const api = engine.catalog.apis.find(a => a.id === 'dexscreener');
  if (!api) return;
  const pairs = await engine.http.getPublic(formatUrl(api.url, { chain, address }), api.rpm);
  if (!Array.isArray(pairs)) throw new Error('Invalid pool reference response');
  const rows = [], seen = new Set();
  for (const p of pairs.slice(0, 64)) {
    if (p?.chainId !== chain || !['raydium', 'orca', 'meteora'].includes(p.dexId) ||
        !p.baseToken || !p.quoteToken || seen.has(p.pairAddress)) continue;
    const token0 = p.baseToken.address, token1 = p.quoteToken.address;
    if ((token0 !== address && token1 !== address) || token0 === token1 ||
        ![token0, token1, p.pairAddress].every(s => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s))) continue;
    const id = 'dex:' + chain + ':' + p.pairAddress;
    const hint = { chain, pool: p.pairAddress, dex: p.dexId, token0, token1 };
    const existing = engine.registry.markets.get(id);
    if (existing) {
      const saved = engine.store.reader.prepare('SELECT token0,token1 FROM pools WHERE chain=? AND pool=?').get(chain, p.pairAddress);
      if (!saved || !((saved.token0 === token0 && saved.token1 === token1) || (saved.token0 === token1 && saved.token1 === token0))) continue;
    }
    const market = existing ?? engine.hints.registerSolanaPair(hint, p);
    if (!market || market.exchange !== p.dexId) continue;
    const base = engine.registry.token(chain, token0).id, quote = engine.registry.token(chain, token1).id;
    if (!((base === market.base && quote === market.quote) || (quote === market.base && base === market.quote))) continue;
    seen.add(p.pairAddress);
    if (!existing) {
      engine.scheduleMeta(base, true);
      engine.scheduleMeta(quote, true);
    }
    const value = Number(p.priceNative);
    const price = decimal(market.base === base ? value : 1 / value);
    if (value > 0 && Number.isFinite(value) && price) rows.push([id, price, '0', decimal(p.volume?.h24), null, null, engine.clock()]);
  }
  if (rows.length) engine.publish(rows);
}

export function placementSeedJob(engine) {
  const { store, registry, clock } = engine;
  const due = store.reader.prepare(`SELECT asset,seedCursor FROM engine_placement_assets WHERE seedAt<=? AND keepUntil>?
    ORDER BY seedAt,asset LIMIT 1`);
  const update = store.writer.prepare('UPDATE engine_placement_assets SET seedCursor=?,seedAt=? WHERE asset=?');
  const defer = store.writer.prepare('UPDATE engine_placement_assets SET seedAt=max(seedAt,?) WHERE asset=?');
  // Keep at most one partial multicall page in memory across budget turns. The durable cursor
  // advances only after a full page; moving to another asset may repeat reads but cannot skip work.
  let last;
  return { id: 'discovery:placement-pools', interval: 15_000,
    ready: () => !!due.get(clock(), clock()),
    async run() {
      const now = clock(), lease = due.get(now, now);
      if (!lease) { last = undefined; return; }
      const asset = registry.assets.get(lease.asset);
      let interval = 300_000;
      try {
        if (engine.evm.has(asset.chain)) {
          if (last?.id !== asset.id) last = { id: asset.id, source: placementEvmSource(engine, asset, update, lease.seedCursor) };
          await last.source.seed();
          interval = last.source.limits.period;
        } else if (registry.chains.get(asset.chain)?.family === 'solana') await seedSolana(engine, asset);
      } catch (error) {
        interval = error instanceof RateLimited ? Math.max(1000, error.retryAt - clock()) : 300_000;
        throw error;
      } finally { defer.run(clock() + interval, asset.id); }
    },
  };
}

/** Ordinary EVM state jobs cover independently discovered pools. During a placement lease,
 * rotate the peer-origin pools through the same state/swap reader with the budgeted public RPC. */
export function placementTrackingJob(engine) {
  const { store, clock, evm } = engine;
  const candidate = store.reader.prepare(`SELECT l.asset,m.id,m.chain FROM engine_placement_assets l
    JOIN markets m ON (m.base=l.asset OR m.quote=l.asset) JOIN engine_market_data d ON d.market=m.id
    WHERE l.keepUntil>? AND l.checkAt<=? AND d.fromHint=1 AND m.chain IN (SELECT value FROM json_each(?))
    ORDER BY l.checkAt,l.asset,(m.id<=l.lastMarket),m.id LIMIT 1`);
  const advance = store.writer.prepare('UPDATE engine_placement_assets SET checkAt=?,lastMarket=? WHERE asset=?');
  const chains = JSON.stringify([...evm.keys()]);
  const retained = store.reader.prepare('SELECT 1 FROM engine_placement_assets WHERE keepUntil>? LIMIT 1');
  // Checking the join on every scheduler tick is unnecessary even if the node has no retained pools.
  let next = 0;
  return { id: 'discovery:placement-state', interval: 15_000, ready: () => clock() >= next && !!retained.get(clock()),
    async run() {
      const time = clock();
      if (time < next) return;
      next = time + 15_000;
      const row = candidate.get(time, time, chains);
      if (!row) { next = time + 60_000; return; }
      const source = evm.get(row.chain);
      advance.run(time + source.limits.period, row.id, row.asset);
      await source.spotCheck(row.id, engine.rpc.publicOnly);
    },
  };
}

/** Send at most one verifiable record per minute (60 per rolling hour). Persist the turn before
 * doing network work so restarts, timeouts and a busy transport cannot monopolize the rotation. */
export const ANNOUNCE_CHUNK = 1000, ANNOUNCE_REFRESH = 30 * 60_000

export function poolAnnouncementJob(engine) {
  const { store, registry, clock, hints, transport } = engine;
  const minute = 60_000, hour = 60 * minute, key = 'intel:pool-announcement:next';
  let next = store.getSetting(key) ?? 0;
  let pending;
  const evm = [...engine.evm.keys()];
  const seeds = JSON.stringify([...registry.seedIds]);
  const venues = JSON.stringify([...registry.venues.values()].filter(v => v.publishMarketData).map(v => v.id));
  // Eligibility of one pool row `p` with market `m` (parameters: time, seeds, time, venues). The chain and retry
  // checks run at pick time. 11-30: one query over every pool (~409k on a busy node) held the main thread for
  // 30-42 s; the pools are now read in ANNOUNCE_CHUNK batches with a yield between them, into a queue.
  const eligible = `p.block IS NOT NULL AND (length(p.tx)=66 OR p.chain='sui' AND length(p.tx) BETWEEN 32 AND 44)
      AND (p.chain NOT IN ('sui','aptos') OR p.liquidity>=${MARKET_POLICY.minPoolLiquidityUsd})
      AND (${FUNDED_ADDED_POOL} OR (
        NOT EXISTS (SELECT 1 FROM engine_history_pools h WHERE h.chain=p.chain AND h.pool=p.pool)
        AND (m.base IN (SELECT asset FROM intel_graduated) OR m.quote IN (SELECT asset FROM intel_graduated)
          OR m.base IN (SELECT value FROM json_each(:seeds))
          OR EXISTS (SELECT 1 FROM engine_placement_assets l WHERE l.asset IN (m.base,m.quote) AND l.keepUntil>:time)
          OR m.base IN (SELECT asset FROM cex_assets))))`
  // The CEX-listed assets are read once per statement: a per-row EXISTS walked every market of popular base assets
  // (WETH and friends), 35 s per rebuild and single 1000-pool batches of 6-14 s on a busy node (11-30 profile).
  const select = `WITH cex_assets(asset) AS MATERIALIZED (SELECT DISTINCT a.asset FROM asset_markets a
      JOIN markets c ON c.id=a.market WHERE c.kind='cex' AND c.exchange IN (SELECT value FROM json_each(:venues)))
    SELECT p.*, r.attemptedAt AS announcedAt, r.retryAt AS announceRetry FROM pools p
    JOIN markets m ON m.id='dex:'||p.chain||':'||p.pool
    LEFT JOIN engine_pool_announcements r ON r.chain=p.chain AND r.pool=p.pool AND r.tx=p.tx`
  const batchEnd = store.reader.prepare(`SELECT chain, pool FROM pools WHERE (chain,pool)>(:chain,:pool)
    ORDER BY chain, pool LIMIT 1 OFFSET ${ANNOUNCE_CHUNK - 1}`)
  // Two statements: an upper bound inside `:end IS NULL OR …` cannot use the primary key, so every batch scanned
  // (and checked) all pools after its start: 6-14 s per early batch on a 412k-pool node (11-30 profile).
  const batch = store.reader.prepare(`${select} WHERE (p.chain,p.pool)>(:chain,:pool)
    AND (p.chain,p.pool)<=(:endChain,:endPool) AND ${eligible}`)
  const tail = store.reader.prepare(`${select} WHERE (p.chain,p.pool)>(:chain,:pool) AND ${eligible}`)
  const fresh = store.reader.prepare(`${select} WHERE p.firstSeen>:since AND ${eligible}`)
  const one = store.reader.prepare(`${select} WHERE p.chain=:chain AND p.pool=:pool AND ${eligible}`)
  const params = time => ({ seeds, time, venues })
  const order = (a, b) => (a.announcedAt ?? -Infinity) - (b.announcedAt ?? -Infinity) || a.firstSeen - b.firstSeen ||
    (a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : 0) || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0)
  let queue = null, builtAt = -Infinity, newest = -Infinity
  const strip = ({ announcedAt, announceRetry, ...pool }) => pool
  async function rebuild(time) {
    const rows = [], args = params(time)
    let after = { chain: '', pool: '' }
    for (;;) {
      const end = batchEnd.get(after)
      const rowsOf = end ? batch.iterate({ ...args, ...after, endChain: end.chain, endPool: end.pool }) : tail.iterate({ ...args, ...after })
      for (const row of rowsOf) rows.push(row)
      if (!end) break
      after = end
      await new Promise(resolve => setImmediate(resolve))
    }
    queue = rows.sort(order)
    builtAt = time
    newest = rows.reduce((max, row) => Math.max(max, row.firstSeen), newest === -Infinity ? time - ANNOUNCE_REFRESH : newest)
  }
  function topUp(time) {
    const known = new Set(queue.map(row => row.chain + '\0' + row.pool))
    for (const row of fresh.iterate({ ...params(time), since: newest })) {
      newest = Math.max(newest, row.firstSeen)
      if (!known.has(row.chain + '\0' + row.pool)) queue.push(row)
    }
    queue.sort(order)
  }
  function pick(chains, time) {
    const allowed = new Set(JSON.parse(chains))
    for (let i = 0; i < queue.length; i++) {
      const queued = queue[i]
      if (!allowed.has(queued.chain) || (queued.announceRetry ?? -Infinity) > time) continue
      const row = one.get({ ...params(time), chain: queued.chain, pool: queued.pool })
      if (!row) { queue.splice(i--, 1); continue }
      queue[i] = row
      if ((row.announceRetry ?? -Infinity) > time) continue
      return row
    }
    return undefined
  }
  function noteAttempt(p, time, retryAt) {
    const index = queue?.findIndex(row => row.chain === p.chain && row.pool === p.pool) ?? -1
    if (index < 0) return
    const [row] = queue.splice(index, 1)
    queue.push({ ...row, announcedAt: time, announceRetry: retryAt })
  }
  const candidate = { async get(chains, time) {
    if (!queue || time - builtAt >= ANNOUNCE_REFRESH) await rebuild(time)
    else topUp(time)
    const row = pick(chains, time)
    return row && strip(row)
  } }
  const mark = store.writer.prepare('INSERT OR REPLACE INTO engine_pool_announcements VALUES (?,?,?,?,?)');
  const added = store.reader.prepare(`SELECT 1 FROM engine_added_pools a JOIN markets m ON m.id='dex:'||a.chain||':'||a.pool
    WHERE a.chain=? AND a.pool=? AND a.state='found'`);
  const refresh = store.writer.prepare(`INSERT INTO engine_pool_history(chain,pool,at,verified) VALUES (?,?,?,1)
    ON CONFLICT(chain,pool) DO UPDATE SET at=max(at,excluded.at),verified=1`);
  return { id: 'discovery:reannounce', interval: minute, ready: () => clock() >= next,
    async run() {
      const time = clock();
      if (time < next) return;
      next = time + minute;
      const chains = [...evm];
      if (engine.tron?.client.endpoint && time >= engine.tron.client.peerDue) chains.push('tron');
      for (const [chain, source] of engine.move ?? [])
        if (source.client.endpoint && time >= source.client.peerDue) chains.push(chain);
      if (pending && pending.until <= time) pending = null;
      const p = pending?.pool ?? await candidate.get(JSON.stringify(chains), time);
      if (!p) return;
      if (!pending) store.transaction(() => {
        store.setSetting(key, next);
        mark.run(p.chain, p.pool, p.tx, time, time + hour);
      });
      if (!pending) noteAttempt(p, time, time + hour);
      const { chain, dex, kind, pool, token0, token1, block, tx } = p;
      const message = { t: 'pool', v: 1, chain, pool, dex, kind, token0, token1, block, tx };
      if (moveChain(chain)) pending ??= { pool: p, cache: new Map(), until: time + 5 * minute };
      try {
        if (!identity(message) || !(await hints.hasCreationReceipt(p, undefined, pending?.cache))) {
          mark.run(chain, pool, tx, time, time + DAY);
          noteAttempt(p, time, time + DAY);
          pending = null;
          return;
        }
      } catch (error) {
        if (!(error instanceof RateLimited)) pending = null;
        throw error;
      }
      pending = null;
      if (moveChain(chain) && !(engine.move.get(chain).known(pool)?.liquidity >= MARKET_POLICY.minPoolLiquidityUsd)) return;
      transport.send('gator/new', message);
      // Agent-added tokens can be older than the catch-up window: serve them by their latest verification.
      if (added.get(p.chain, p.pool)) refresh.run(p.chain, p.pool, time);
    },
  };
}
