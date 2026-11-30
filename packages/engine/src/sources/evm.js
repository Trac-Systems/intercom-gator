import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { address, decodeEvent, field, multiRead, poolStateCalls, poolStateValue, STATE_KINDS,
  swapValue, v4PoolId, v4StateCall, word, ZERO } from './evm-abi.js'
import { resolveCurveCreations, identifyCurvePools } from './curve.js'
import { MARKET_POLICY } from '../../../store/src/markets.js'
import { decimal } from '../obs/index.js'
import { logWindow } from './bundle-adapter.js'
import { RateLimited } from '../scheduler/index.js'
import { seedMemo, seedMemoKey } from './seed-memo.js'
import { packedLogQueue } from './evm-log-queue.js'
import { evmTrades } from './evm-trades.js'

// One address/ID chunk per trade job. Reserve queue capacity for factory discoveries.
// seed: probes per seed page (one Multicall3 eth_call per 128 lookups, so a page costs the same RPCs at any size);
// hot: tokens (by seed value) whose pairs form the plan's priority prefix, probed every hotInterval instead of every
// period. 24 probes per 300 s on small needed ~61 h for Polygon's 17,542 probes and ~2.3 h on large (11-20).
const LIMITS = {
  small: { tracked: 32, chunk: 8, seed: 256, hot: 25, hotInterval: 60_000, deepInterval: 120_000, tokens: 100, blocks: 2, period: 300_000 },
  normal: { tracked: 128, chunk: 16, seed: 256, hot: 40, hotInterval: 10_000, deepInterval: 60_000, tokens: 300, blocks: 4, period: 90_000 },
  large: { tracked: 256, chunk: 32, seed: 256, hot: 60, hotInterval: 5_000, deepInterval: 30_000, tokens: 300, blocks: 8, period: 45_000 },
}
// Pools per state refresh: one Multicall3 eth_call carries up to 128 reads (4 per concentrated pool, 1 per V2
// pair); a page is filled by reads, so V2-heavy chains refresh up to 128 pools per call.
const REFRESH_POOLS = 32
const REFRESH_CALLS = 128
// Anchors (the deepest funded pool of each token) with this many first get the deep cadence.
const DEEP_POOLS = 16
// Hot seed pages of all chains together may spend this share of the profile's minute budget.
export const SEED_SHARE = 0.25
const seedSpend = new WeakMap()
function recentSeedSpend(rpc, now) {
  const log = seedSpend.get(rpc) ?? []
  while (log.length && log[0] <= now - 60_000) log.shift()
  seedSpend.set(rpc, log)
  return log
}
const USD_QUOTE = /^(?:USDC(?:\.E)?|USDBC|USDT0?|USD₮0|DAI|USDG|USDB|BUSD|CUSD)$/i
const DAY = 86400_000
const hex = (n) => '0x' + n.toString(16)
const token = (addr) => (addr === ZERO ? 'native' : addr)
const uint = (value) => (/^0x[\da-f]+$/i.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null)
const MAX_PACKED_LOG = 2 * 1024 ** 2
function packLog(log) {
  const json = JSON.stringify(log)
  if (Buffer.byteLength(json) > MAX_PACKED_LOG) return json
  const packed = 'z:' + deflateRawSync(json, { level: 1 }).toString('base64')
  return packed.length < json.length ? packed : json
}
function readLog(log) {
  return JSON.parse(log.startsWith('z:') ?
    inflateRawSync(Buffer.from(log.slice(2), 'base64'), { maxOutputLength: MAX_PACKED_LOG }).toString('utf8') : log)
}
async function readOnce(cache, key, load) {
  if (!cache.has(key)) cache.set(key, await load())
  return cache.get(key)
}

// Fees belong to each V3 factory. V4 allows arbitrary keys; these are its common no-hook conventions.
export function variants(d) {
  switch (d.kind) {
    case 'v2': return [['0xe6a43905']]
    case 'v3':
    case 'pancake-v3': return (d.feeTiersPpm ?? []).map(fee => ['0x1698ee82', fee])
    case 'velodrome-v2': return [0, 1].map(stable => ['0x79bc57d5', stable])
    case 'solidly-v1': return [0, 1].map(stable => ['0x6801cc30', stable])
    case 'slipstream': return [1, 50, 100, 200, 2000].map(spacing => ['0x28af8d0b', spacing])
    case 'v4': return [[100, 1], [500, 10], [3000, 60], [10000, 200]]
    default: return []
  }
}

/** Seed order of signed assets: the asset's own rank, else the best rank among signed assets of its coin group or
 * ticker (a W-prefixed wrapper also takes its unwrapped ticker's). A chain deployment such as Polygon WBTC has no
 * price, so no rank, until its first pool is found; sorted by address it waited behind ~180 tokens (11-20). */
export function seedValue(registry) {
  const best = new Map()
  const note = (key, rank) => { if (rank > 0 && !(best.get(key) <= rank)) best.set(key, rank) }
  for (const a of registry.catalog.assets) {
    const rank = registry.assets.get(a.id)?.rank ?? a.rank
    if (!(rank > 0)) continue
    note('s:' + a.symbol?.toUpperCase(), rank)
    if (a.coin) note('c:' + a.coin, rank)
  }
  return (a) => {
    const symbol = a.symbol?.toUpperCase() ?? ''
    return Math.min(a.rank > 0 ? a.rank : Infinity, (a.coin && best.get('c:' + a.coin)) || Infinity,
      best.get('s:' + symbol) ?? Infinity,
      symbol.length > 2 && symbol[0] === 'W' ? best.get('s:' + symbol.slice(1)) ?? Infinity : Infinity)
  }
}

/** Plan currency pairs and deployment methods separately so each job builds only one page of calldata. */
export function seedPlan(source) {
  const { chain, registry } = source
  const roster = source.coverage?.members()
  const max = roster?.split ? Infinity : source.limits.tokens
  const native = registry.assets.get(chain.id + ':native')
  const wrappedSymbol = native && 'W' + native.symbol.toUpperCase()
  function quoteOrder(q) {
    if (wrappedSymbol && q.symbol?.toUpperCase() === wrappedSymbol) return 0
    if (q.symbol === 'USDC') return 1
    return USD_QUOTE.test(q.symbol) ? 2 : 3
  }
  const quotes = [...source.quotes.values()]
    .sort((a, b) => quoteOrder(a) - quoteOrder(b) || a.address.localeCompare(b.address)).map(q => q.address)
  const value = seedValue(registry)
  const assets = registry.catalog.assets.filter(a => a.id.startsWith(chain.id + ':') && address(a.address))
    .map(a => registry.assets.get(a.id) ?? a)
    .filter(a => !a.rank || a.rank <= max)
    .map(a => ({ a, v: value(a) }))
    .sort((x, y) => x.v - y.v || x.a.address.localeCompare(y.a.address)).map(x => x.a)
  // Signed coin-group deployments are probed regardless of the rank cutoff: one may be its coin's only on-chain
  // market (TAP on Ethereum beside the CEX-only TAP Protocol native) and cannot earn a rank without a price.
  const members = registry.catalog.assets.filter(a => a.coin && a.id.startsWith(chain.id + ':') && address(a.address))
    .map(a => a.address).sort()
  // Also cover signed quote deployments on chains whose token list contains only the native currency.
  const currencies = [...new Set([...quotes, ...assets.slice(0, max).map(a => a.address), ...members])]
  const pairs = new Map()
  const nativePairs = chain.deployments.some(d => d.kind === 'v4') && native
  const counterparts = nativePairs ? [...quotes, ZERO] : quotes
  // The quotes and the most valuable tokens come first; their pairs form the priority prefix.
  const hotCurrencies = quotes.length + (source.limits.hot ?? 0)
  let hotPairs = 0
  for (const [i, a] of currencies.entries()) {
    for (const b of counterparts) {
      if (a === b) continue
      const pair = [a, b].sort()
      pairs.set(pair.join(':'), pair)
    }
    if (i < hotCurrencies) hotPairs = pairs.size
  }
  const methods = chain.deployments.flatMap(d => variants(d).map(args => ({ d, args })))
  const ordered = [...pairs.values()]
  const ranked = assets.filter(a => value(a) < Infinity).length
  if (!roster?.split) return { pairs: ordered, methods, hot: hotPairs * methods.length, ranked }
  // Split (DESIGN 5.3): this node's assigned pairs, the shared first pair and a repair sample. The priority-prefix
  // pairs among them stay first, so value-ordered hot seeding also applies to the node's slice.
  const hotKeys = new Set(ordered.slice(0, hotPairs).map(p => p.join(':')))
  const mine = roster.seedPairs(chain.id, ordered, source.clock())
  const first = mine.filter(p => hotKeys.has(p.join(':')))
  return { pairs: first.concat(mine.filter(p => !hotKeys.has(p.join(':')))), methods, hot: first.length * methods.length,
    ranked }
}

export function probe(pair, method) {
  const [a, b] = pair, { d, args } = method
  if (a === ZERO && d.kind !== 'v4') return null
  const key = [d.address, a, b, ...args].join(':')
  const candidate = { key, dex: d.name, kind: d.kind, token0: token(a), token1: token(b), manager: d.address }
  if (d.kind === 'v4') {
    candidate.spacing = args[1]
    candidate.pool = v4PoolId(a, b, ...args)
    candidate.call = v4StateCall(d.address, candidate.pool)
  } else {
    if (['velodrome-v2', 'solidly-v1'].includes(d.kind)) candidate.stable = args[1] === 1
    candidate.call = { to: d.address, data: args[0] + word(a) + word(b) + (args.length > 1 ? word(args[1]) : '') }
  }
  return candidate
}

/** Regenerate only the signed factory's supported methods for a claimed seed pair. */
export function seedProbesFor(source, { dex, kind, token0, token1, pool }) {
  const pair = [token0 === 'native' ? ZERO : token0, token1]
  return source.chain.deployments.filter(d => d.name === dex && d.kind === kind)
    .flatMap(d => variants(d).map(args => probe(pair, { d, args })))
    .filter(p => p && (kind !== 'v4' || p.pool === pool))
}

/** A successful log scan advances a durable cursor atomically with its decode queue. */
export class EvmSource {
  constructor({ chain, store, rpc, registry, publish, discover, profile = store.profile, dex, coverage, clock = Date.now }) {
    Object.assign(this, { chain, store, rpc, registry, publish, discover, coverage, clock })
    this.packLog = store.evidence ? packLog : JSON.stringify
    this.limits = LIMITS[profile] ?? LIMITS.normal
    this.definition = dex?.evm.find(d => d.chain === chain.id)
    // The catalog omits Sync and factory fee tiers. Read both from the same effective signed bundle.
    const syncs = (dex?.events ?? []).filter(e => e.signature.startsWith('Sync('))
    this.chain = { ...chain, events: { ...chain.events }, deployments: chain.deployments.map(d => {
      const raw = this.definition?.deployments.find(v => v.address.toLowerCase() === d.address)
      const ids = dex?.kinds.find(k => k.id === d.kind)?.events ?? []
      const extra = syncs.filter(e => ids.includes(e.id))
      return { ...d, feeTiersPpm: raw ? raw.feeTiersPpm : d.feeTiersPpm, topics: [...d.topics, ...extra.map(e => e.topic0)] }
    }) }
    for (const e of syncs) if (this.chain.deployments.some(d => d.topics.includes(e.topic0)))
      this.chain.events[e.topic0] = { topic: e.topic0, emitter: 'pool', signature: e.signature, topicCount: 1, dataWords: 2 }
    const db = store.writer
    const trades = evmTrades(store)
    this.cursor = db.prepare('SELECT block FROM engine_heads WHERE chain=?')
    this.advance = db.prepare('INSERT OR REPLACE INTO engine_heads VALUES (?,?)')
    this.enqueue = db.prepare('INSERT OR IGNORE INTO engine_logs(chain,block,idx,log) VALUES (?,?,?,?)')
    this.creation = db.prepare('INSERT OR IGNORE INTO engine_logs VALUES (?,?,?,?,1)')
    this.queue = db.prepare(`SELECT * FROM engine_logs WHERE chain=? AND block=(
      SELECT block FROM engine_logs WHERE chain=? ORDER BY creation DESC,block LIMIT 1) ORDER BY idx`)
    this.laneSize = db.prepare('SELECT count(*) AS n FROM engine_logs WHERE chain=? AND creation=?')
    this.trackCursor = db.prepare('INSERT OR REPLACE INTO engine_pool_scans VALUES (?,?,?,?)')
    // Joining the effective prices view here would materialize its entire union.
    const price = field => store.evidence ? `(CASE WHEN pd.asset IS NULL THEN px.${field} ELSE pd.${field} END)` : 'px.' + field
    this.tracked = store.reader.prepare(`WITH bounds AS (SELECT ? AS tradeFrom, ? AS priceFrom), candidates AS (
      SELECT p.*,s.block AS scanned,s.polled,
        (m.base IN (SELECT asset FROM watchlist UNION SELECT asset FROM portfolio)
          OR m.quote IN (SELECT asset FROM watchlist UNION SELECT asset FROM portfolio)) AS pinned,
        EXISTS (SELECT 1 FROM asset_markets a JOIN markets c ON c.id=a.market
          WHERE a.asset=m.base AND c.kind='cex') AS listed,
        CASE WHEN ${price('at')}>=bounds.priceFrom AND ${price('trust')}<>'red' THEN
          (SELECT sum(t.baseVolume) FROM engine_trades t WHERE t.market=m.id AND t.at>=bounds.tradeFrom) * ${price('priceReal')}
        END AS turnoverUsd
      FROM pools p JOIN markets m ON m.id='dex:'||p.chain||':'||p.pool
      JOIN engine_market_data d ON d.market=m.id LEFT JOIN engine_pool_scans s USING(chain,pool)
      LEFT JOIN main.prices px ON px.asset=m.base
      ${store.evidence ? 'LEFT JOIN price_buffer.price_deltas pd ON pd.asset=m.base' : ''}
      CROSS JOIN bounds
      WHERE p.chain=? AND d.fromHint=0)
      SELECT * FROM candidates ORDER BY pinned DESC,
        max(coalesce(liquidity,0),coalesce(turnoverUsd,0)) * (1 + listed) DESC, listed DESC, pool LIMIT ?`)
    this.pending = db.prepare('SELECT 1 FROM engine_logs WHERE chain=? LIMIT 1')
    this.localPool = db.prepare(`SELECT 1 FROM pools p JOIN engine_market_data d
      ON d.market='dex:'||p.chain||':'||p.pool WHERE p.chain=? AND d.fromHint=0 LIMIT 1`)
    const queueSize = db.prepare('SELECT count(*) AS n FROM engine_logs WHERE chain=?')
    this.queueSize = { get: id => ({ n: queueSize.get(id).n + (id === this.chain.id ? this.logBatches?.size() ?? 0 : 0) }) }
    this.done = db.prepare('DELETE FROM engine_logs WHERE chain=? AND block=? AND idx=?')
    if (store.deferred) {
      this.logBatches = packedLogQueue(store, this.chain.id)
      const head = this.cursor
      this.cursor = { get: id => (id === this.chain.id ? this.logBatches.head() : undefined) ?? head.get(id) }
      this.legacyLog = db.prepare('SELECT 1 FROM engine_logs WHERE chain=? AND block=? AND idx=?')
      this.legacyBlock = db.prepare('SELECT * FROM engine_logs WHERE chain=? AND block=? ORDER BY idx')
    }
    this.poolInfo = db.prepare(`SELECT p.*,k.stable,k.spacing,d.fromHint FROM pools p JOIN engine_market_data d
      ON d.market='dex:'||p.chain||':'||p.pool LEFT JOIN engine_pool_parameters k USING(chain,pool)
      WHERE p.chain=? AND p.pool=?`)
    this.saveParams = db.prepare(`INSERT INTO engine_pool_parameters VALUES (?,?,?,?) ON CONFLICT(chain,pool)
      DO UPDATE SET stable=excluded.stable,spacing=excluded.spacing
      WHERE (stable,spacing) IS NOT (excluded.stable,excluded.spacing)`)
    this.saveCreation = db.prepare(`INSERT INTO engine_pool_history(chain,pool,at,verified) VALUES (?,?,?,1)
      ON CONFLICT(chain,pool) DO UPDATE SET at=excluded.at,verified=1 WHERE at IS NOT excluded.at OR verified<>1`)
    this.addTrade = trades.save
    this.volume = db.prepare(store.deferred
      ? `SELECT coalesce(sum(baseVolume),0) AS v FROM (
          SELECT baseVolume,at,block,idx FROM engine_trades WHERE market=? AND at BETWEEN ? AND ? ORDER BY at,block,idx)`
      : 'SELECT coalesce(sum(baseVolume),0) AS v FROM engine_trades WHERE market=? AND at BETWEEN ? AND ?')
    this.purge = trades.purge
    this.unknown = db.prepare(`INSERT INTO engine_v4_lookup VALUES (?,?,?,?,?,?) ON CONFLICT(chain,pool)
      DO UPDATE SET lastSeen=excluded.lastSeen,log=excluded.log`)
    this.lookup = db.prepare(
      'SELECT * FROM engine_v4_lookup WHERE chain=? AND nextBlock>=0 ORDER BY nextBlock DESC,pool LIMIT 1'
    )
    this.forget = db.prepare('DELETE FROM engine_v4_lookup WHERE chain=? AND pool=?')
    this.lookupRange = Math.min(200000, logWindow(chain.endpoints ?? []))
    // The old 128-block ceiling was sized for chain-wide swaps. An address-filtered creation
    // query can cover a whole polling period even on subsecond chains, within the endpoint limit.
    const periodBlocks = chain.blockTime > 0 ? Math.ceil(2 * this.limits.period / chain.blockTime) : chain.range
    this.creationWindow = Math.min(this.lookupRange, 4096, Math.max(chain.range, periodBlocks))
    this.span = this.creationWindow
    this.tradeSpan = chain.range
    this.tradeChunk = this.limits.chunk
    this.pendingHeads = new Map()
    this.work = new Map()
    this.knownTopics = Object.keys(this.chain.events)
    const creationTopics = Object.values(this.chain.events)
      .filter(e => e.emitter === 'factory' || e.signature.startsWith('Initialize(')).map(e => e.topic)
    this.creators = [...new Set(this.chain.deployments.filter(d => d.topics.some(t => creationTopics.includes(t)))
      .map(d => d.address))]
    this.creatorChunk = 16
    this.creationFilter = { address: this.creators, topics: [creationTopics] }
    this.quotes = new Map((this.definition?.quoteTokens ?? chain.quotes.map(address =>
      registry?.assets.get(chain.id + ':' + address) ?? { address })).map(q => [q.address.toLowerCase(), { ...q, address: q.address.toLowerCase() }]))
    this.seedCursor = 'engine-seed/' + chain.id
    const savedSeed = store.getSetting(this.seedCursor)
    this.seedWake = savedSeed?.wake ?? 0
    this.planVersion = savedSeed?.layout ?? 'solo'
    this.seedMemo = db.prepare('SELECT retryAt FROM engine_seed_attempts WHERE chain=? AND probe=?')
    this.legacySeedMemo = !!db.prepare(`SELECT 1 FROM engine_seed_attempts
      WHERE chain=? AND probe>='0x' AND probe<'0y' LIMIT 1`).get(chain.id)
    this.cacheSeed = db.prepare(`INSERT INTO engine_seed_attempts VALUES (?,?,?) ON CONFLICT(chain,probe)
      DO UPDATE SET retryAt=excluded.retryAt WHERE excluded.retryAt IS NOT retryAt`)
    this.seedAttempts = seedMemo(store)
    this.expireSeed = db.prepare('DELETE FROM engine_seed_attempts WHERE chain=? AND retryAt<=?')
    this.assetPrice = store.reader.prepare('SELECT priceReal,trust FROM prices WHERE asset=? AND at>=? AND priceReal>0')
    this.saveDepth = db.prepare('UPDATE pools SET liquidity=:depth WHERE chain=:chain AND pool=:pool AND liquidity IS NOT :depth')
    // The deepest funded pool of each token: one fresh pool keeps a token's price confirmed. The 16 deepest pools
    // overall were mostly one token's fee tiers (BSC: USDT/WBNB), and a token's other pools waited for a rotation.
    this.anchors = db.prepare(`WITH funded AS (SELECT p.*,k.spacing,k.stable FROM pools p JOIN engine_market_data d
        ON d.market='dex:'||p.chain||':'||p.pool LEFT JOIN engine_pool_parameters k USING(chain,pool)
        WHERE p.chain=? AND d.fromHint=0 AND p.kind IN ('v2','v3','v4','pancake-v3','slipstream','velodrome-v2','solidly-v1')
        AND p.liquidity>=?),
      sides AS (SELECT pool,token0 AS token,liquidity FROM funded UNION ALL SELECT pool,token1,liquidity FROM funded),
      best AS (SELECT pool,row_number() OVER (PARTITION BY token ORDER BY liquidity DESC,pool) AS r FROM sides)
      SELECT * FROM funded WHERE pool IN (SELECT pool FROM best WHERE r=1) ORDER BY liquidity DESC,pool LIMIT ?`)
    this.refreshAt = 0
    this.nextPool = 0
    this.nextDeep = 0
    this.deepAt = 0
    this.seedHot = true
    // One-time swap look-back for funded tracked pools without a decoded swap (lookback()).
    this.recentTrade = db.prepare('SELECT 1 FROM engine_trades WHERE market=? AND at>=? LIMIT 1')
    this.lookbackKey = 'engine-lookback/' + chain.id
    this.lookbackBlocks = Math.min(this.lookupRange, Math.ceil(DAY / (chain.blockTime > 0 ? chain.blockTime : 12_000)))
    this.lookbackJob = null
    this.lookbackAt = 0
    this.adoptQueue()
  }
  adoptQueue() {
    const chain = this.chain.id, db = this.store.writer
    const legacy = db.prepare('SELECT block,idx,log FROM engine_logs WHERE chain=? AND creation=-1 ORDER BY block DESC,idx DESC')
    if (!this.laneSize.get(chain, -1).n) return
    const keep = db.prepare('UPDATE engine_logs SET creation=? WHERE chain=? AND block=? AND idx=?')
    this.store.transaction(() => {
      const remaining = [3072, 1024]
      let oldest, newest
      for (const row of legacy.all(chain)) {
        const log = readLog(row.log), event = this.chain.events[log.topics?.[0]]
        const swap = event && decodeEvent(log, event)
        const creation = this.creationFilter.topics[0].includes(event?.topic)
        const known = creation ? swap && this.deployment(swap.emitter, event) : swap && this.poolInfo.get(chain, swap.pool)
        const lane = Number(creation)
        if (known && remaining[lane] > 0) {
          keep.run(lane, chain, row.block, row.idx)
          remaining[lane]--
        } else {
          newest ??= row.block
          oldest = row.block
          this.done.run(chain, row.block, row.idx)
        }
      }
      if (oldest != null) this.gap('legacy-untracked-or-overflow', oldest, newest)
    })
  }
  async chainHead() {
    if (this.latest && this.clock() - this.latest.at < 15_000) return this.latest
    if (this.readingHead) return this.readingHead
    this.readingHead = this.rpc.call(this.chain.id, 'eth_getBlockByNumber', ['latest', false]).then(header => {
      const block = uint(header?.number)
      if (block == null) throw new Error('Invalid chain head')
      const fee = uint(header.baseFeePerGas)
      if (fee != null) this.store.setSetting('engine-fee/' + this.chain.id, {
        chain: this.chain.name, at: this.clock(), kind: 'baseFee', value: decimal(fee / 1e9) + ' gwei',
      })
      this.latest = { block: Math.max(0, block - 2), tip: block, ts: uint(header.timestamp), at: this.clock() }
      // The chain's own pace from this node's head reads (10+ minutes apart): the signed block time can be stale
      // (BSC: 0.75 s signed, 0.45 s measured 11-22), and New-list ages are dated with it.
      const ts = this.latest.ts
      if (ts != null) {
        this.firstHead ??= { tip: block, ts }
        if (this.blockSeconds == null && !this.pacing && (this.paceReads ?? 0) < 3) this.measurePace(block, ts)
        if (ts - this.firstHead.ts >= 600 && block > this.firstHead.tip)
          this.blockSeconds = (ts - this.firstHead.ts) / (block - this.firstHead.tip)
      }
      return this.latest
    })
    try { return await this.readingHead } finally { this.readingHead = null }
  }
  // One header about an hour back (at the signed pace) gives the pace at start (three tries); without it New-list
  // ages wait ten minutes for a second head read and fall back to first sight meanwhile. A minute of span is
  // enough: Base made 1,800 blocks in 360 s on 11-22 (0.2 s, signed 2 s).
  measurePace(tip, ts) {
    const back = Math.min(tip, Math.ceil(3_600_000 / (this.chain.blockTime > 0 ? this.chain.blockTime : 12_000)))
    if (back < 1) return
    const block = tip - back
    this.paceReads = (this.paceReads ?? 0) + 1
    this.pacing = this.rpc.call(this.chain.id, 'eth_getBlockByNumber', [hex(block), false]).then(header => {
      const then = uint(header?.timestamp)
      if (then == null || uint(header.number) !== block || ts - then < 60 || !(block < this.firstHead?.tip)) return
      this.firstHead = { tip: block, ts: then }
      const latest = this.latest?.tip > tip && this.latest.ts != null ? this.latest : { tip, ts }
      this.blockSeconds = (latest.ts - then) / (latest.tip - block)
    }, () => {}).finally(() => { this.pacing = null })
  }
  async creationLogs(filter) {
    // Only advance the chain cursor after every address partition has succeeded. If the
    // budget runs out between calls, reuse the completed partitions for this exact range.
    const key = [filter.fromBlock, filter.toBlock, this.creatorChunk].join('/')
    if (this.partitions?.key !== key) this.partitions = { key, cache: new Map() }
    const logs = []
    for (let i = 0; i < this.creators.length; i += this.creatorChunk) {
      const address = this.creators.slice(i, i + this.creatorChunk)
      const part = await readOnce(this.partitions.cache, i, () => this.rpc.call(this.chain.id, 'eth_getLogs', [{ ...filter, address }]))
      if (!Array.isArray(part)) { this.partitions = null; throw new Error('Invalid creation logs') }
      for (const log of part) logs.push(log)
    }
    this.partitions = null
    return logs
  }
  gap(lane, from, to) {
    const key = 'engine-gap/' + this.chain.id + '/' + lane
    const count = (this.store.getSetting(key)?.count ?? 0) + 1
    this.store.setSetting(key, { from, to, count, at: this.clock() }, { background: true })
  }
  writeLogs(creation, write) {
    const chain = this.chain.id, statement = creation ? this.creation : this.enqueue
    const queue = this.logBatches
    if (!queue) return write((block, idx, log) => statement.run(chain, block, idx, this.packLog(log)).changes)
    const rows = [], keys = new Set(), room = queue.room()
    write((block, idx, log) => {
      const key = block + ':' + idx
      if (keys.has(key) || queue.has(block, idx) || this.legacyLog.get(chain, block, idx)) return 0
      const text = JSON.stringify(log)
      if (!room.rows || text.length > room.chars || text.length > 32 * 1024) {
        return statement.run(chain, block, idx, this.packLog(log)).changes
      }
      room.rows--
      room.chars -= text.length
      keys.add(key)
      rows.push([block, idx, Number(creation), text])
      return 1
    })
    queue.append(rows)
  }
  async scan(last, filter, creation, accept, advance, rpc = this.rpc) {
    const chain = this.chain.id, lane = creation ? 'creation' : rpc === this.rpc ? 'trades' : 'public-trades'
    const span = creation ? 'span' : 'tradeSpan'
    const window = creation ? this.creationWindow : this.chain.range
    // A single slow endpoint may grant only one call per minute. Keep the sampled height
    // for its next grant so header requests cannot consume every available token.
    const previousHead = this.pendingHeads.get(lane)
    let sample = previousHead
    if (!sample || this.clock() >= sample.expires) {
      let block
      if (rpc === this.rpc) block = (await this.chainHead()).block
      else {
        const tip = uint(await rpc.call(chain, 'eth_blockNumber', []))
        if (tip == null) throw new Error('Invalid public chain head')
        block = Math.max(0, tip - 2)
      }
      sample = { block, expires: this.clock() + 600_000 }
    }
    const head = sample.block
    this.pendingHeads.delete(lane)
    const next = last == null ? head : last + 1
    if (next > head) return
    const from = head - next >= 2 * window ? head - this[span] + 1 : next
    const to = Math.min(head, from + this[span] - 1)
    let logs
    try {
      const query = { ...filter, fromBlock: hex(from), toBlock: hex(to) }
      logs = creation ? await this.creationLogs(query) : await rpc.call(chain, 'eth_getLogs', [query])
    } catch (e) {
      // A healthy endpoint may have just spent its token on the header and all fallback
      // endpoints may fail. Give that healthy endpoint a chance to answer the log request.
      this.pendingHeads.set(lane, sample)
      if (!(e instanceof RateLimited)) {
        if (creation && from === to) {
          this.partitions = null
          this.creatorChunk = Math.max(1, Math.floor(Math.min(this.creators.length, this.creatorChunk) / 2))
        } else if (!creation && from === to) this.tradeChunk = Math.max(1, Math.floor(this.tradeChunk / 2))
        this[span] = Math.max(1, Math.floor(this[span] / 2))
      }
      throw e
    }
    if (!Array.isArray(logs)) throw new Error('Invalid log result')
    await this.store.batchWrites(() => {
      if (next < from) this.gap(lane, next, from - 1)
      const capacity = creation ? 1024 : 3072
      const pending = this.logBatches?.size(Number(creation)) ?? 0
      let remaining = Math.max(0, capacity - this.laneSize.get(chain, Number(creation)).n - pending)
      let missed = null
      this.writeLogs(creation, insert => {
        for (const log of logs) {
          const block = uint(log?.blockNumber), idx = uint(log?.logIndex)
          if (block == null || block < from || block > to || idx == null || !/^0x[0-9a-f]{64}$/i.test(log.transactionHash))
            continue
          const event = this.chain.events[log.topics?.[0]]
          if (!event || !filter.topics[0].includes(event.topic)) continue
          const decoded = decodeEvent(log, event)
          if (!decoded || !accept(decoded, event, block)) continue
          if (remaining > 0) remaining -= insert(block, idx, log)
          else missed = Math.min(missed ?? block, block)
        }
      })
      if (missed != null) this.gap(lane + '-overflow', missed, to)
      advance(to)
    })
    this[span] = Math.min(window, this[span] + 1)
  }
  async logs() {
    if (!this.creators.length) return
    const chain = this.chain.id
    await this.scan(this.cursor.get(chain)?.block, this.creationFilter, true,
      (decoded, event) => !!this.deployment(decoded.emitter, event), to => {
        if (this.logBatches) this.logBatches.advance(to)
        else this.advance.run(chain, to)
      })
  }
  async trades() {
    const chain = this.chain.id
    const tracked = this.coverage?.trades(this) ?? this.tracked.all(this.clock() - DAY, this.clock() - MARKET_POLICY.maxPriceAge, chain, this.limits.tracked)
    if (this.logBatches) for (const p of tracked) {
      const pending = this.logBatches.scan(p.pool)
      if (pending) ({ scanned: p.scanned, polled: p.polled } = pending)
    }
    // Keep priority order among equally overdue pools, and visit the least recently polled group first.
    tracked.sort((a, b) => (a.polled ?? -1) - (b.polled ?? -1))
    // A tracked pool without any swap scan leaves its token without 24 h turnover, which hides it as dust.
    this.tradesBacklog = tracked.length > this.tradeChunk && tracked.some(p => p.polled == null)
    const group = [], topics = new Set()
    let emitter
    for (const p of tracked) {
      const d = this.chain.deployments.find(d => d.name === p.dex && d.kind === p.kind)
      if (!d) continue
      const singleton = p.pool.length === 66 ? d.address : null
      if (group.length && emitter !== singleton) continue
      emitter = singleton
      group.push({ ...p, topics: d.topics })
      for (const t of d.topics) if (!this.creationFilter.topics[0].includes(t)) topics.add(t)
      if (group.length === this.tradeChunk) break
    }
    if (!group.length || !topics.size) return
    const selected = new Map(group.map(p => [p.pool, p]))
    const ids = [...selected.keys()]
    const filter = { address: emitter ?? ids, topics: emitter ? [[...topics], ids] : [[...topics]] }
    const previous = group.map(p => p.scanned).filter(n => n != null)
    await this.scan(previous.length ? Math.min(...previous) : null, filter, false,
      (s, e, b) => selected.get(s.pool)?.topics.includes(e.topic) && (selected.get(s.pool).scanned ?? -1) < b &&
        (emitter ? s.emitter === emitter : e.emitter === 'pool'), to => {
        for (const p of group) {
          const scanned = Math.max(to, p.scanned ?? 0), polled = this.clock()
          if (this.logBatches) this.logBatches.track(p.pool, scanned, polled)
          else this.trackCursor.run(chain, p.pool, scanned, polled)
        }
      }, group.some(p => p.fromHint) ? this.rpc.publicOnly : this.rpc)
    await this.lookback(tracked)
  }
  /** One-time swap look-back (DESIGN 5.3). A funded tracked pool's first scan starts at the chain head, so its token
   * stayed dust until someone swapped while we watched (Polygon UNI/CRV with priced pools, 11-20). Once per pool,
   * walk back up to a day of blocks (bundle log window), newest first in chunks from one chain range (a busy pool
   * answers small), doubling, and enqueue only each pool's
   * newest swap: one header decodes it. At most one call per max(15 s, hot interval); errors never fail the scan. */
  async lookback(tracked) {
    const chain = this.chain.id, now = this.clock()
    if (this.lookbackAt > now) return
    let job = this.lookbackJob
    if (!job) {
      const done = new Set(this.store.getSetting(this.lookbackKey) ?? [])
      const group = [], topics = new Set()
      let emitter
      // Deepest first: the main pool of a token decides whether the token leaves dust.
      for (const p of [...tracked].sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0))) {
        if (p.scanned == null || done.has(p.pool) || !(p.liquidity >= MARKET_POLICY.minPoolLiquidityUsd) ||
            this.recentTrade.get('dex:' + chain + ':' + p.pool, now - DAY)) continue
        const d = this.chain.deployments.find(d => d.name === p.dex && d.kind === p.kind)
        const swaps = (d?.topics ?? []).filter(t => this.chain.events[t]?.signature.startsWith('Swap('))
        if (!swaps.length) continue
        const singleton = p.pool.length === 66 ? d.address : null
        if (group.length && emitter !== singleton) continue
        emitter = singleton
        group.push(p)
        for (const t of swaps) topics.add(t)
        if (group.length === this.tradeChunk) break
      }
      if (!group.length) return
      job = this.lookbackJob = { group: group.map(p => p.pool), pools: new Set(group.map(p => p.pool)), emitter,
        topics: [...topics], to: Math.min(...group.map(p => p.scanned)), left: this.lookbackBlocks,
        span: Math.min(this.lookbackBlocks, this.chain.range), fails: 0,
        rpc: group.some(p => p.fromHint) ? this.rpc.publicOnly : this.rpc }
    }
    this.lookbackAt = now + Math.max(15_000, this.limits.hotInterval ?? this.limits.period)
    const from = Math.max(0, job.to - job.span + 1), ids = [...job.pools]
    let logs
    try {
      logs = await job.rpc.call(chain, 'eth_getLogs', [{ address: job.emitter ?? ids,
        topics: job.emitter ? [job.topics, ids] : [job.topics], fromBlock: hex(from), toBlock: hex(job.to) }])
      if (!Array.isArray(logs)) throw new Error('Invalid log result')
    } catch (error) {
      if (error instanceof RateLimited) { this.lookbackAt = Math.max(this.lookbackAt, error.retryAt ?? 0); return }
      job.span = Math.max(1, Math.floor(job.span / 2))
      if (++job.fails >= 3) this.finishLookback(job)
      return
    }
    const newest = new Map()
    for (const log of logs) {
      const block = uint(log?.blockNumber), idx = uint(log?.logIndex)
      if (block == null || block < from || block > job.to || idx == null || !/^0x[0-9a-f]{64}$/i.test(log.transactionHash))
        continue
      const event = this.chain.events[log.topics?.[0]]
      if (!event || !job.topics.includes(event.topic)) continue
      const s = decodeEvent(log, event)
      if (!s || s.type !== 'swap' || !job.pools.has(s.pool) ||
          (job.emitter ? s.emitter !== job.emitter : event.emitter !== 'pool')) continue
      const prev = newest.get(s.pool)
      if (!prev || block > prev.block || (block === prev.block && idx > prev.idx)) newest.set(s.pool, { block, idx, log })
    }
    await this.store.batchWrites(() => this.writeLogs(false, insert => {
      for (const [pool, { block, idx, log }] of newest) {
        insert(block, idx, log)
        job.pools.delete(pool)
      }
    }))
    job.left -= job.to - from + 1
    job.to = from - 1
    job.span = Math.min(2 * job.span, this.lookbackBlocks, 10_000)
    if (!job.pools.size || job.left <= 0 || job.to < 0) this.finishLookback(job)
  }
  finishLookback(job) {
    const done = (this.store.getSetting(this.lookbackKey) ?? []).filter(p => !job.group.includes(p))
    this.store.setSetting(this.lookbackKey, [...done, ...job.group].slice(-1024), { background: true })
    this.lookbackJob = null
  }
  deployment(emitter, event) {
    return this.chain.deployments.find((d) => d.address === emitter.toLowerCase() && d.topics.includes(event.topic))
  }
  async memo(key, fn) {
    return readOnce(this.work, key, fn)
  }
  async read(calls, block, rpc = this.rpc) {
    const values = []
    for (let i = 0; i < calls.length; i += 128) {
      const chunk = calls.slice(i, i + 128)
      values.push(
        ...(await this.memo(JSON.stringify([rpc === this.rpc, block, chunk]), () =>
          multiRead(rpc, this.chain, chunk, hex(block))
        ))
      )
    }
    return values
  }
  async identify(events, block, read = this.read.bind(this)) {
    const unknown = new Map()
    for (const { swap, event } of events) {
      if (event.emitter === 'pool' && !this.poolInfo.get(this.chain.id, swap.pool)) unknown.set(swap.pool, event)
    }
    const curve = [], pairs = []
    for (const [pool, event] of unknown) {
      if (event.signature.startsWith('TokenExchange(')) curve.push(pool)
      else pairs.push([pool, event])
    }
    const curvePools = await identifyCurvePools(curve, this.chain.deployments, block, read)
    if (!pairs.length) return curvePools
    const selectors = ['0x0dfe1681', '0xd21220a7', '0xc45a0155', '0xddca3f43', '0x22be3de1']
    if (this.chain.deployments.some(d => d.kind === 'slipstream')) selectors.push('0xd0c93a7c') // tickSpacing()
    const headers = await read(
      pairs.flatMap(([to]) =>
        selectors.map((data) => ({ to, data }))
      ),
      block
    )
    const candidates = []
    for (const [i, [pool, event]] of pairs.entries()) {
      const [a, b, f, fee, stable, spacing] = headers.slice(i * selectors.length, (i + 1) * selectors.length)
      const token0 = address(a),
        token1 = address(b),
        factory = address(f)
      if (!token0 || !token1 || !factory || token0 === token1) continue
      const d = this.deployment(factory, event)
      if (!d) continue
      const args = word(token0) + word(token1)
      let data = '0xe6a43905' + args
      if (d.kind.includes('v3')) {
        if (uint(fee) == null) continue
        data = '0x1698ee82' + args + word(fee)
      } else if (d.kind === 'slipstream') {
        if (!(uint(spacing) > 0 && uint(spacing) <= 0x7fffff)) continue
        data = '0x28af8d0b' + args + word(spacing) // getPool(address,address,int24)
      } else if (d.kind === 'velodrome-v2' || d.kind === 'solidly-v1') {
        if (![0, 1].includes(uint(stable))) continue
        data = (d.kind === 'solidly-v1' ? '0x6801cc30' : '0x79bc57d5') + args + word(stable)
      }
      candidates.push({ pool, token0, token1, dex: d.name, kind: d.kind, call: { to: factory, data } })
    }
    // A pool claiming a known factory is insufficient. Check the factory's reverse mapping.
    const verified = await read(
      candidates.map((p) => p.call),
      block
    )
    return curvePools.concat(candidates.filter((p, i) => address(verified[i]) === p.pool))
  }
  async vaultPairs(events, block, read = this.read.bind(this)) {
    const calls = new Map()
    for (const { swap, event } of events)
      if (swap.pair && this.deployment(swap.emitter, event) && !this.poolInfo.get(this.chain.id, swap.pool)) {
        calls.set(swap.pool, { to: swap.emitter, data: '0xf94d4668' + word(swap.pool) })
      }
    const result = await read([...calls.values()], block)
    const pairs = new Map()
    for (const [i, id] of [...calls.keys()].entries()) {
      const data = result[i]
      const offset = Number(field(data, 0)) / 32
      if (!Number.isSafeInteger(offset) || offset < 3) continue
      const size = Number(field(data, offset))
      if (!Number.isSafeInteger(size) || size < 2 || size > 64) continue
      const tokens = Array.from({ length: size }, (_, j) => {
        const v = field(data, offset + 1 + j)
        return v == null ? null : address('0x' + word(v))
      })
      if (tokens.some((t) => !t)) continue
      // One wire market per pool. Pick its same two tokens on every peer, even for a multi-token vault.
      const ordered = tokens.sort(
        (a, b) =>
          Number(this.chain.quotes.includes(b)) - Number(this.chain.quotes.includes(a)) || a.localeCompare(b)
      )
      pairs.set(id, ordered.slice(0, 2).sort())
    }
    return pairs
  }
  async resolvePools(valid, block, at, read) {
    const chain = this.chain.id
    await resolveCurveCreations(valid, block, read)
    const vaults = await this.vaultPairs(valid, block, read)
    const pools = new Map()
    for (const { swap, event, log } of valid) {
      if (!swap.pool) continue
      const existing = pools.get(swap.pool) ?? this.poolInfo.get(chain, swap.pool)
      const d = this.deployment(swap.emitter, event)
      if (existing) {
        if (swap.type === 'pool' && d && existing.dex === d.name && existing.kind === d.kind) {
          pools.set(swap.pool, { ...existing, block, tx: log.transactionHash, firstSeen: Math.min(existing.firstSeen, at),
            spacing: swap.spacing ?? existing.spacing, stable: swap.stable ?? existing.stable })
        } else pools.set(swap.pool, existing)
      } else if (d && (swap.type === 'pool' || vaults.has(swap.pool))) {
        const [token0, token1] = vaults.get(swap.pool) ?? [swap.token0, swap.token1]
        pools.set(swap.pool, {
          chain,
          pool: swap.pool,
          dex: d.name,
          kind: d.kind,
          token0: token(token0),
          token1: token(token1),
          spacing: swap.spacing, stable: swap.stable,
          block,
          tx: log.transactionHash,
          firstSeen: at,
        })
      }
    }
    for (const p of await this.identify(
      valid.filter((e) => !pools.has(e.swap.pool)),
      block, read
    )) {
      const tx = valid.find((e) => e.swap.pool === p.pool).log.transactionHash
      pools.set(p.pool, {
        chain,
        pool: p.pool,
        dex: p.dex,
        kind: p.kind,
        token0: p.token0,
        token1: p.token1,
        block,
        tx,
        firstSeen: at,
      })
    }
    return pools
  }
  async readDecimals(pools, block, read) {
    const chain = this.chain.id
    const missing = new Set()
    for (const p of pools.values())
      for (const to of [p.token0, p.token1]) {
        if (to !== 'native' && this.registry.assets.get(chain + ':' + to)?.decimals == null) missing.add(to)
      }
    const decimals = new Map()
    const targets = [...missing]
    const values = await read(
      targets.map((to) => ({ to, data: '0x313ce567' })),
      block
    )
    for (const [i, to] of targets.entries()) {
      const d = uint(values[i])
      if (d != null && d <= 77) decimals.set(to, d)
    }
    return decimals
  }
  /** Resolve the claimed pool from a canonical receipt with the public-only client.
   * Reuse completed reads when a later step hits an endpoint or profile rate limit. */
  async verifyPoolHint(hint, rpc, cache, history) {
    const { chain, tx } = hint
    const once = (key, load) => readOnce(cache, key, load)
    const receipt = await once('receipt', () => rpc.call(chain, 'eth_getTransactionReceipt', [tx]))
    if (receipt === null || receipt?.status === '0x0') return false
    if (receipt?.transactionHash?.toLowerCase() !== tx || !Array.isArray(receipt.logs) ||
        !/^0x[0-9a-f]{64}$/i.test(receipt.blockHash) || uint(receipt.blockNumber) == null)
      throw new Error('Invalid hint receipt')
    if (receipt.logs.length > 1024) return null
    const block = uint(receipt.blockNumber)
    if (block !== hint.block) return false
    const events = []
    for (const log of receipt.logs) {
      const event = this.chain.events[log?.topics?.[0]]
      if (!event || log.transactionHash?.toLowerCase() !== tx || log.blockHash !== receipt.blockHash ||
          uint(log.blockNumber) !== block) continue
      const swap = decodeEvent(log, event)
      if (!swap || (event.emitter !== 'pool' && !this.deployment(swap.emitter, event))) continue
      if (history && swap.type !== 'pool' && swap.type !== 'curve-deployment') continue
      if (swap.pool === hint.pool || swap.type === 'curve-deployment') events.push({ log, event, swap })
    }
    if (!events.length) return false
    const header = await once('header', () => rpc.call(chain, 'eth_getBlockByNumber', [hex(block), false]))
    if (uint(header?.number) !== block || uint(header?.timestamp) == null || header.hash !== receipt.blockHash)
      return null
    const at = uint(header.timestamp) * 1000
    // The history index serves a pool by its creation or (agent-added tokens, §5.3) its latest verification
    // time, so a creation block older than the window is accepted; the receipt and factory checks still apply.
    if (history && (receipt.status !== '0x1' || at > this.clock() + 120_000)) return null
    const read = (calls, at) => once(JSON.stringify([at, calls]), () => multiRead(rpc, this.chain, calls, hex(at)))
    const pools = await this.resolvePools(events, block, at, read)
    const pool = pools.get(hint.pool)
    if (!pool) return null
    if (pool.token0 !== hint.token0 || pool.token1 !== hint.token1 ||
        pool.dex !== hint.dex || pool.kind !== hint.kind) return false
    const creation = receipt.status === '0x1' && events.some(e => this.matchesCreation(e, pool, header.hash))
    if (history && !creation) return false
    const decimals = await this.readDecimals([pool], block, read)
    // A live receipt or independent scan can finish during these public reads.
    const known = this.registry.markets.has('dex:' + chain + ':' + hint.pool)
    if (history && (!history.wanted() || known)) return null
    // Catch-up can also deliver an old creation after a recent independent verification.
    const archival = !known && at < this.clock() - 7 * DAY && this.historyRetention
    // The node has finished its independent checks. Capacity is inconclusive for the sender.
    if (archival && !archival.canRetainRemote()) return null
    const registered = this.store.transaction(() => {
      const market = this.registry.pool(pool, {
        token0: { decimals: decimals.get(pool.token0) }, token1: { decimals: decimals.get(pool.token1) },
      }, true)
      if (market) {
        this.saveParameters(pool)
        if (creation) this.saveCreation.run(chain, pool.pool, at)
        if (archival) archival.retainRemote.run(chain, pool.pool)
        history?.onRegistered(pool)
      }
      return market
    })
    return registered ? pool : false
  }
  matchesCreation({ swap, log, event }, pool, hash) {
    if (swap.type !== 'pool' || swap.pool !== pool.pool || log.transactionHash !== pool.tx ||
        !/^0x[0-9a-f]{64}$/i.test(hash) || log.blockHash !== hash) return false
    const deployment = this.deployment(swap.emitter, event)
    return deployment?.name === pool.dex && deployment.kind === pool.kind &&
      token(swap.token0) === pool.token0 && token(swap.token1) === pool.token1
  }
  hasPools() {
    const query = this.coverage?.members().split ? this.coverage.known : this.localPool
    return !!query.get(this.chain.id)
  }
  stateReady() {
    const now = this.clock()
    return this.hasPendingLogs() ||
      ((this.refreshAt <= now || (this.chain.multicall && this.deepAt <= now)) && this.hasPools())
  }
  hasPendingLogs() {
    return !!(this.logBatches?.size() || this.pending.get(this.chain.id))
  }
  async scheduledState() {
    // A chain with a constant stream of launchpad creations always had queued logs, so its pools were never
    // refreshed (robinhood: 1,236 stored pools, no live token, 11-20). The refresh is one call per period and runs
    // before decoding, so an always-overdue state page and queued swaps both get their turn.
    if (!this.hasPendingLogs()) return this.refreshState()
    try {
      await this.refreshState()
    } catch (error) {
      // A failing refresh must not hold up decoding; it waits a period before the next attempt.
      if (error instanceof RateLimited) throw error
      this.refreshAt = this.clock() + this.limits.period
    }
    for (let i = 0; i < this.limits.blocks; i++) {
      await this.state()
      if (!this.hasPendingLogs()) break
    }
  }
  async state() {
    const chain = this.chain.id, legacy = this.queue.all(chain, chain)
    const queued = this.logBatches?.next(legacy, block => this.legacyBlock.all(chain, block)) ?? legacy
    if (!queued.length) return this.refreshState()
    const block = queued[0].block
    if (this.decodeBlock !== block) this.work.clear()
    this.decodeBlock = block
    const batch = queued
    const events = batch.map((r) => {
      const log = readLog(r.log),
        event = this.chain.events[log.topics[0]]
      return { ...r, log, event, swap: event && decodeEvent(log, event) }
    })
    const peerOrigin = events.some(e => !e.creation && e.swap?.pool && this.poolInfo.get(chain, e.swap.pool)?.fromHint)
    const rpc = peerOrigin ? this.rpc.publicOnly : this.rpc
    const headerKey = 'header' + peerOrigin + block
    const header = await this.memo(headerKey, () =>
      rpc.call(chain, 'eth_getBlockByNumber', [hex(block), false])
    )
    const ts = uint(header?.timestamp)
    if (ts == null || uint(header.number) !== block) {
      this.work.delete(headerKey)
      throw new Error('Invalid block header')
    }
    const at = ts * 1000
    const valid = events.filter((e) => e.swap && (!e.log.blockHash || e.log.blockHash === header.hash))
    const read = (calls, at) => this.read(calls, at, rpc)
    const pools = await this.resolvePools(valid, block, at, read)
    const creations = new Set()
    for (const entry of valid) {
      if (entry.swap.type !== 'pool') continue
      const pool = pools.get(entry.swap.pool)
      if (pool && this.matchesCreation(entry, pool, header.hash)) creations.add(pool.pool)
    }
    const decimals = await this.readDecimals(pools, block, read)
    const discoveries = [],
      rows = new Map()
    await this.store.batchWrites(() => {
      for (const { swap, event, log } of valid) {
        if (swap.type === 'swap' && event.emitter === 'manager' && !pools.has(swap.pool)) {
          this.unknown.run(chain, swap.pool, swap.emitter, block, this.clock(), this.packLog(log))
        }
      }
      for (const p of pools.values()) {
        const old = this.poolInfo.get(chain, p.pool)
        const market = this.registry.pool(p, {
          token0: { decimals: decimals.get(p.token0) },
          token1: { decimals: decimals.get(p.token1) },
        }, !!p.fromHint && !creations.has(p.pool))
        if (market && p.block === block && creations.has(p.pool)) this.saveCreation.run(chain, p.pool, at)
        if (!old || p.block === block) this.saveParameters(p)
        if (!old || (p.tx && !old.tx)) discoveries.push(p)
      }
      this.purge.run(this.clock() - DAY)
      for (const { swap, idx } of valid) {
        if (!['swap', 'sync'].includes(swap.type) || at < this.clock() - DAY) continue
        const p = pools.get(swap.pool),
          market = this.registry.markets.get('dex:' + chain + ':' + swap.pool)
        if (!p || !market || (swap.type === 'sync' && p.kind !== 'v2' && p.stable == null)) continue
        const amount = swapValue(
          swap,
          p,
          this.registry.assets.get(chain + ':' + p.token0)?.decimals,
          this.registry.assets.get(chain + ':' + p.token1)?.decimals,
          market.inverse
        )
        if (!amount) continue
        if (swap.type === 'swap') this.addTrade.run(market.id, block, idx, at, amount.baseVolume)
        rows.set(market.id, [market.id, decimal(amount.price), 0, null, null, null, at])
      }
      for (const row of rows.values()) row[2] = decimal(this.volume.get(row[0], at - DAY, at).v)
    })
    for (const p of discoveries) this.discover(p)
    this.publish([...rows.values()])
    // Ingest before acknowledging the decode queue. A crash can replay work; both obs and volume deduplicate.
    const acknowledge = () => {
      for (const r of batch) {
        if (r.batch) this.logBatches.done(block, r.idx, r.batch)
        else this.done.run(chain, block, r.idx)
      }
    }
    if (this.logBatches && batch.every(row => row.batch)) {
      this.store.transaction(acknowledge)
    } else {
      this.store.deferred?.flush({ seal: false })
      await this.store.batchWrites(acknowledge)
    }
    this.work.clear()
  }
  /** V4 pool IDs hash the currencies. Resolve older pools through indexed Initialize logs,
   * preserving progress when a provider imposes a maximum block span. */
  async lookupV4() {
    const chain = this.chain.id,
      item = this.lookup.get(chain)
    if (!item) return
    const event = Object.values(this.chain.events).find(
      (e) => e.emitter === 'manager' && e.signature.startsWith('Initialize(')
    )
    if (!event || this.clock() - item.lastSeen > DAY) {
      this.forget.run(chain, item.pool)
      return
    }
    const from = Math.max(0, item.nextBlock - this.lookupRange + 1)
    let matches
    try {
      matches = await this.rpc.call(chain, 'eth_getLogs', [
        {
          address: item.manager,
          topics: [event.topic, item.pool],
          fromBlock: hex(from),
          toBlock: hex(item.nextBlock),
        },
      ])
    } catch (error) {
      if (!(error instanceof RateLimited)) this.lookupRange = Math.max(1, Math.floor(this.lookupRange / 2))
      throw error
    }
    if (!Array.isArray(matches)) throw new Error('Invalid Initialize log result')
    const initialization = matches.find(
      (log) =>
        log.address?.toLowerCase() === item.manager &&
        log.topics?.[0] === event.topic &&
        decodeEvent(log, event)?.pool === item.pool &&
        uint(log.blockNumber) != null &&
        Number(log.blockNumber) >= from &&
        Number(log.blockNumber) <= item.nextBlock &&
        uint(log.logIndex) != null &&
        /^0x[0-9a-f]{64}$/i.test(log.transactionHash)
    )
    await this.store.batchWrites(() => {
      if (initialization || this.poolInfo.get(chain, item.pool)) {
        this.writeLogs(false, insert => {
          for (const log of [initialization, readLog(item.log)].filter(Boolean)) {
            insert(uint(log.blockNumber), uint(log.logIndex), log)
          }
        })
        this.forget.run(chain, item.pool)
      } else {
        this.store.writer
          .prepare('UPDATE engine_v4_lookup SET nextBlock=? WHERE chain=? AND pool=?')
          .run(from - 1, chain, item.pool)
      }
    })
  }
  saveParameters(p) {
    if (p.spacing != null || p.stable != null)
      this.saveParams.run(p.chain, p.pool, p.stable == null ? null : Number(p.stable), p.spacing ?? null)
  }
  metadata(addr) {
    const asset = this.registry.assets.get(this.chain.id + ':' + addr)
    return asset?.decimals == null ? this.quotes.get(addr) ?? asset : asset
  }
  usd(addr) {
    const id = this.chain.id + ':'
    const cutoff = this.clock() - MARKET_POLICY.maxPriceAge
    const own = this.assetPrice.get(id + addr, cutoff)
    if (own) return own.trust === 'red' ? null : own.priceReal
    const quote = this.quotes.get(addr)
    if (quote && USD_QUOTE.test(quote.symbol)) return 1
    const native = this.registry.assets.get(id + 'native')
    if (native && quote?.symbol?.toUpperCase() === 'W' + native.symbol.toUpperCase())
      return this.usd('native')
    return null
  }
  async snapshots(pools, read, decimals) {
    const groups = pools.map(poolStateCalls)
    const values = await read(groups.flat())
    let offset = 0
    return pools.map((p, i) => {
      const part = values.slice(offset, offset + groups[i].length)
      offset += groups[i].length
      if (p.slot0) part.unshift(p.slot0)
      const state = poolStateValue(p, part, [p.token0, p.token1].map(a => decimals?.get(a) ?? this.metadata(a)?.decimals))
      if (!state || state.empty) return state
      const usd0 = this.usd(p.token0), usd1 = this.usd(p.token1)
      let depth = null
      if (usd0 || usd1) {
        const a = state.reserve0 * (usd0 || state.price * usd1), b = state.reserve1 * (usd1 || usd0 / state.price)
        depth = p.kind === 'v4' ? a + b : 2 * Math.min(a, b)
      }
      return { price: state.price, liquidity: Number.isFinite(depth) ? depth : null }
    })
  }
  stateRow(m, price, at) {
    return [m.id, decimal(m.inverse ? 1 / price : price), decimal(this.volume.get(m.id, at - DAY, at).v),
      null, null, null, at]
  }
  seedReady() {
    const layout = this.coverage?.members().version ?? 'solo'
    if (this.planVersion !== layout) {
      this.planVersion = layout
      this.plan = null
      this.seedWake = 0
    }
    return this.seedWake <= this.clock()
  }
  /** Trades job pacing: at hotInterval while tracked pools have never been scanned for swaps, else per period. */
  tradesDelay() {
    return this.tradesBacklog && this.limits.hotInterval ? Math.max(15_000, this.limits.hotInterval) : this.limits.period
  }
  /** Seed job pacing: the priority prefix (quotes and the most valuable tokens) runs at hotInterval while all
   * chains' seed pages spent less than SEED_SHARE of the profile minute budget; otherwise, and after the prefix,
   * once per period. A busy node (the owner's: 570 of 900 per minute) still gets its share. */
  seedDelay() {
    if (!this.seedHot || !this.limits.hotInterval) return this.limits.period
    const limit = this.rpc?.budget?.limit
    if (!limit || !this.rpc) return this.limits.hotInterval
    const now = this.clock(), log = recentSeedSpend(this.rpc, now), share = Math.max(1, Math.floor(limit * SEED_SHARE))
    if (log.length < share) return this.limits.hotInterval
    // Over the share: wait until it frees (a whole period stalled every chain's seeder at once).
    return Math.min(this.limits.period, Math.max(this.limits.hotInterval, log[log.length - share] + 60_000 - now))
  }
  nextProbes() {
    this.seedReady()
    const now = this.clock()
    let restart = false
    // Ranks arrive with the first CEX prices, after a fresh node built its plan in address order. Rebuild once more
    // tokens can be valued and start over: answered probes are memoized, so the walk costs no requests.
    if (this.plan && now - this.plan.at >= 60_000 && this.seedHot) {
      const fresh = seedPlan(this)
      if (fresh.ranked > this.plan.ranked) { this.plan = { ...fresh, at: now }; restart = true }
      else this.plan.at = now
    }
    this.plan ??= { ...seedPlan(this), at: now }
    const { pairs, methods } = this.plan
    const total = pairs.length * methods.length
    const saved = this.store.getSetting(this.seedCursor) ?? {}
    let pos = !restart && (saved.layout ?? 'solo') === this.planVersion && saved.next < total ? saved.next : 0
    const batch = [], limit = this.chain.multicall ? this.limits.seed : 1
    // Keep CPU/SQLite work bounded too, including when a rank change leaves a cached page in front of us.
    let visited = 0
    if (!total) this.seedWake = Infinity
    if (this.seedWake > now) return null
    while (pos < total && batch.length < limit && visited++ < limit * 16) {
      const pair = pairs[Math.floor(pos / methods.length)], method = methods[pos++ % methods.length]
      const p = probe(pair, method)
      if (!p) continue
      const chain = this.chain.id
      p.cacheKey = this.seedAttempts && seedMemoKey(p.key)
      const retryAt = (p.cacheKey && (this.seedAttempts.retryAt(chain, p.cacheKey, now) ??
        this.seedMemo.get(chain, 'h:' + p.cacheKey)?.retryAt)) ??
        ((!p.cacheKey || this.legacySeedMemo) ? this.seedMemo.get(chain, p.key)?.retryAt : undefined)
      if (!(retryAt > now)) batch.push(p)
    }
    this.seedHot = pos < this.plan.hot
    return { batch, next: pos % total, end: pos === total, layout: this.planVersion }
  }
  /** Resolve deterministic factory/manager probes at one block and read the found pools' state.
   * Shared by the ranked seeder and the one-token add path (intel/add-token.js). */
  async probeBatch(batch, read) {
    const lookups = await read(batch.map(p => p.call)), found = []
    for (const [i, candidate] of batch.entries()) {
      const result = lookups[i]
      if (candidate.kind === 'v4') {
        if (!BigInt.asUintN(160, field(result, 0) ?? 0n)) continue
        candidate.slot0 = result
      } else {
        const id = address(result)
        if (!id || id === ZERO) continue
        candidate.pool = id
      }
      found.push(candidate)
    }
    return { found, states: await this.snapshots(found, read) }
  }
  async seed() {
    const chain = this.chain.id, now = this.clock()
    // A later budget denial must not force another successful factory lookup at a different block.
    if (!this.seedWork || now - this.seedWork.started > MARKET_POLICY.maxPriceAge) {
      const page = this.nextProbes()
      if (!page) return
      this.seedWork = { ...page, started: now, cache: new Map() }
    }
    const work = this.seedWork
    const { batch } = work
    const rows = [], retry = new Map()
    if (batch.length) {
      work.header ??= await this.chainHead()
      const { tip, ts } = work.header
      if (ts == null) { this.latest = null; this.seedWork = null; throw new Error('Invalid seed block timestamp') }
      const at = ts * 1000
      const read = async calls => {
        const out = []
        for (let i = 0; i < calls.length; i += 128) {
          const chunk = calls.slice(i, i + 128)
          if (!work.cache.has(JSON.stringify(chunk))) recentSeedSpend(this.rpc, this.clock()).push(this.clock())
          try {
            out.push(...await readOnce(work.cache, JSON.stringify(chunk), () => multiRead(this.rpc, this.chain, chunk, hex(tip))))
          } catch (error) {
            // Providers may no longer serve state at this block. Resample on a transport/chain
            // error, but keep the exact page and completed reads on local budget exhaustion.
            if (!(error instanceof RateLimited)) { this.seedWork = null; this.latest = null }
            throw error
          }
        }
        return out
      }
      const { found, states } = await this.probeBatch(batch, read)
      await this.store.batchWrites(() => {
        for (const [i, candidate] of found.entries()) {
          const state = states[i]
          if (!state || (!state.empty && state.liquidity == null)) retry.set(candidate.key, 15 * 60_000)
          if (!state || state.empty || !(state.liquidity >= MARKET_POLICY.minPoolLiquidityUsd)) continue
          const p = { ...candidate, chain, liquidity: state.liquidity, firstSeen: now }
          const market = this.registry.pool(p, { token0: this.metadata(p.token0), token1: this.metadata(p.token1) })
          if (market) {
            this.saveParameters(p)
            rows.push(this.stateRow(market, state.price, at))
          }
        }
      })
      if (rows.length) {
        this.coverage?.announceSeeds(this, rows)
        this.publish(rows)
      }
    }
    this.store.transaction(() => {
      for (const p of batch) {
        const retryAt = now + (retry.get(p.key) ?? 6 * 3600_000)
        if (!this.seedAttempts?.record(chain, p.cacheKey, now, retryAt)) {
          this.cacheSeed.run(chain, p.cacheKey ? 'h:' + p.cacheKey : p.key, retryAt)
        }
      }
      let wake = 0
      if (work.end) {
        if (!this.expireSeed.run(chain, now).changes) {
          wake = this.store.writer.prepare('SELECT min(retryAt) AS at FROM engine_seed_attempts WHERE chain=?').get(chain).at ?? 0
          const pending = this.seedAttempts?.nextRetry(chain, now)
          if (pending) wake = Math.min(wake || pending, pending)
        }
        this.plan = null // refresh ranked membership at the next pass
      }
      this.store.setSetting(this.seedCursor, { next: work.next, wake, ...(work.layout !== 'solo' && { layout: work.layout }) }, { background: true })
      this.seedWake = this.planVersion === work.layout ? wake : 0
    })
    this.seedWork = null
  }
  /** One multicall per period (DESIGN 5.3): the token anchors (deepest funded pool per token) in rotation, then the
   * address rotation of all pools, filled up to 128 reads. The 16 deepest anchors are also read every deepInterval.
   * Address order alone took 40 min on large to revisit BSC's 1,701 pools (11-20); and while the deep read was due
   * (every 60 s against a 90 s period on normal) the old deepest-pool rotation never ran, so a token's pools beyond
   * the 16 deepest aged past their 10 min window and its price fell back to unconfirmed around minute 10. */
  async refreshState() {
    const now = this.clock(), chain = this.chain.id, multicall = !!this.chain.multicall
    const anchors = multicall ? this.anchors.all(chain, MARKET_POLICY.minPoolLiquidityUsd, this.limits.tracked) : []
    const fixed = multicall && this.deepAt <= now ? anchors.slice(0, DEEP_POOLS) : []
    if (fixed.length || this.deepAt <= now) this.deepAt = now + (this.limits.deepInterval ?? this.limits.period)
    if (this.refreshAt > now) {
      if (fixed.length) await this.readPoolState(fixed, this.rpc)
      return
    }
    if (this.coverage?.members().split) {
      // Split: the deepest anchors keep every node's cadence (like the shared core); the page is the slice.
      if (fixed.length) await this.readPoolState(fixed, this.rpc)
      await this.coverage.state(this, multicall ? REFRESH_POOLS : 1)
      this.refreshAt = this.clock() + this.limits.period
      return
    }
    const page = new Map()
    let calls = 0
    const add = (p, room) => {
      if (page.has(p.pool)) return true
      const n = multicall ? poolStateCalls({ ...p, manager: ZERO }).length : REFRESH_CALLS
      if (page.size && calls + n > room) return false
      page.set(p.pool, p)
      calls += n
      return true
    }
    for (const p of fixed) add(p, REFRESH_CALLS)
    // Anchors beyond the deep set rotate through three quarters of the page, the address rotation takes the rest.
    const rotation = anchors.slice(DEEP_POOLS)
    if (this.nextDeep >= rotation.length) this.nextDeep = 0
    let taken = 0
    while (multicall && taken < rotation.length && add(rotation[(this.nextDeep + taken) % rotation.length], REFRESH_CALLS * 3 / 4))
      taken++
    this.nextDeep += taken
    const rest = this.store.reader.prepare(`SELECT p.*,k.spacing,k.stable FROM pools p JOIN engine_market_data d
      ON d.market='dex:'||p.chain||':'||p.pool LEFT JOIN engine_pool_parameters k USING(chain,pool)
      WHERE p.chain=? AND d.fromHint=0 AND p.kind IN
      ('v2','v3','v4','pancake-v3','slipstream','velodrome-v2','solidly-v1') ORDER BY p.pool LIMIT ? OFFSET ?`)
      .all(chain, multicall ? REFRESH_CALLS : 1, this.nextPool)
    let used = 0
    while (used < rest.length && add(rest[used], REFRESH_CALLS)) used++
    if (page.size) await this.readPoolState([...page.values()], this.rpc)
    this.nextPool = used === rest.length && rest.length < (multicall ? REFRESH_CALLS : 1) ? 0 : this.nextPool + used
    this.refreshAt = this.clock() + this.limits.period
  }
  async spotCheck(market, rpc, reads = new Map()) {
    const [, chain, id] = market.split(':')
    const pool = this.poolInfo.get(chain, id)
    if (!pool) return
    if (STATE_KINDS.includes(pool.kind)) return this.readPoolState([pool], rpc)
    // Other pools (including singleton managers) report prices through swap events.
    // Read the most recent range allowed by the bundle for this specific pool.
    const head = uint(await readOnce(reads, 'head', () => rpc.call(chain, 'eth_blockNumber', [])))
    if (head == null) return
    const deployment = this.chain.deployments.find(d => d.name === pool.dex && d.kind === pool.kind)
    const singleton = id.length === 66
    if (singleton && !deployment) return
    const logs = await readOnce(reads, 'logs', () => rpc.call(chain, 'eth_getLogs', [{
      address: singleton ? deployment.address : id,
      topics: singleton ? [this.knownTopics, id] : [this.knownTopics],
      fromBlock: hex(Math.max(0, head - Math.min(this.span, 8) + 1)), toBlock: hex(head),
    }]))
    if (!Array.isArray(logs)) return
    const m = this.registry.markets.get(market)
    for (let i = logs.length - 1; i >= 0; i--) {
      const log = logs[i]
      const event = this.chain.events[log?.topics?.[0]], block = uint(log?.blockNumber)
      if (!event || block == null || block > head) continue
      const swap = decodeEvent(log, event)
      if (swap?.type !== 'swap' || swap.pool !== id || (singleton && swap.emitter !== deployment.address)) continue
      const value = swapValue(swap, pool, this.registry.assets.get(chain + ':' + pool.token0)?.decimals,
        this.registry.assets.get(chain + ':' + pool.token1)?.decimals, m.inverse)
      if (!value) continue
      const header = await rpc.call(chain, 'eth_getBlockByNumber', [hex(block), false])
      const ts = uint(header?.timestamp)
      if (ts == null || uint(header.number) !== block || header.hash !== log.blockHash) return
      const at = ts * 1000
      this.publish([[market, decimal(value.price), decimal(this.volume.get(market, at - DAY, at).v), null, null, null, at]])
      return
    }
  }
  async readPoolState(pools, rpc) {
    const at = this.clock(), rows = []
    pools = pools.map(p => ({ ...p, manager: this.chain.deployments.find(d => d.kind === p.kind && d.name === p.dex)?.address }))
      .filter(p => p.kind !== 'v4' || p.manager)
    const states = await this.snapshots(pools, calls => multiRead(rpc, this.chain, calls))
    this.store.transaction(() => {
      for (const [i, p] of pools.entries()) {
        const state = states[i], m = this.registry.markets.get('dex:' + p.chain + ':' + p.pool)
        if (!state || !m) continue
        if (state.empty || state.liquidity != null)
          this.saveDepth.run({ depth: state.empty ? 0 : state.liquidity, chain: p.chain, pool: p.pool })
        if (!state.empty) rows.push(this.stateRow(m, state.price, at))
      }
    })
    this.coverage?.announceSeeds(this, rows)
    this.publish(rows)
  }
}
