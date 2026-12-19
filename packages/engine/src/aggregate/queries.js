import { finishSteps, runSliced, sortSlices } from '../../../store/src/work-slices.js'

// Markets lists: how long a request waits for a fresh list before it takes the last finished one, how old that one may
// be, and how many views keep one.
export const LIST_WAIT_MS = 300
export const LIST_STALE_MS = 120_000
// A list older than LIST_STALE_MS is still served after LIST_WAIT_MS while its new build runs, up to this age.
export const LIST_SERVE_MAX_MS = 30 * 60_000
// The dashboard gives up after 15 s and a cold list build on a large node takes 12-26 s (owner node 12-03, right after a
// restart). The default Markets tabs are therefore built in the background after start and every LIST_WARM_MS, and any
// page of a list (another offset, Movers) is served from the last finished build of the same list.
export const LIST_WARM_MS = 10 * 60_000
export const LIST_WARM_TABS = ['all', 'trending', 'gainers', 'losers']
const LIST_FULL_KEEP = 32
// A list finished less than this long ago answers directly without a new build. Every build scans all assets (owner node
// 12-03: ~440k rows, 37% of the main thread when tabs were requested every 30 s), so requests must not each start one.
export const LIST_FRESH_MS = 60_000
const LIST_KEEP = 64
import { MARKET_POLICY } from '../../../store/src/markets.js'
import { coverageTarget } from '../scheduler/index.js'
import { exchangeRows, trackVenueVolumes } from './venue-trust.js'
import { marketUsdVolume } from './collisions.js'
import { volumeOrder } from './volume-guard.js'
import { bestState, chainLabel, contractRole, explorerUrl, linkGroups, representativeOrder, rowOrder } from './coins.js'

const MEMBER_PRICE_FACTOR = 2

const DAY = 86400_000
const page = (rows, { limit = 100, offset = 0 } = {}) => rows.slice(offset, offset + limit)
const value = (n) => (n == null ? null : Number(n))
const ALL_ROWS = Number.MAX_SAFE_INTEGER
/** A collapsed row passes its list's figure filters on the coin's own figures (the representative's change). */
const mover = (row) => row.trust !== 'red' && row.volume24h >= MARKET_POLICY.moverMinVolumeUsd
const tabMatches = (tab, row) =>
  tab === 'trending' ? row.trending != null : tab === 'gainers' ? row.change24h > 0 && mover(row)
    : tab === 'losers' ? row.change24h < 0 && mover(row) : true
/** The store's default order for a markets tab. */
export function listOrder({ tab = 'all', sort, order } = {}) {
  sort ??= tab === 'trending' ? 'trending' : ['gainers', 'losers'].includes(tab) ? 'change24h' : 'rank'
  order ??= ['rank', 'symbol', 'name'].includes(sort) || (tab === 'losers' && sort === 'change24h') ? 'asc' : 'desc'
  return { sort, order }
}

/** Filter by local source time before paging. The counter covers the complete matching list. */
export function pageByAge(rows, { include, offset = 0, limit = rows.length }, now, maxAge, timestamp) {
  const items = [], hidden = { stale: 0, unconfirmed: 0, dust: 0 }
  let matches = 0
  for (const row of rows) {
    const at = timestamp(row)
    const stale = at == null || at < now - maxAge
    if (stale) hidden.stale++
    if (stale && include !== 'hidden') continue
    if (matches >= offset && items.length < limit) items.push({ ...row,
      visibility: stale ? 'stale' : 'live', staleSince: stale && at != null ? at + maxAge : null })
    matches++
  }
  return { items, hidden }
}

/** Normalize the contract syntax in the bundle's venue probes, retaining digits in asset labels. */
function derivativeBase(venue, raw) {
  let symbol = raw.toUpperCase()
  const catalogBase = venue?.catalogCache?.get(symbol)?.pair?.[0]
  if (typeof catalogBase === 'string' && catalogBase) return catalogBase.toUpperCase()
  if (venue?.format?.mode === 'fixed-quote') return symbol

  switch (venue?.id) {
    case 'bitfinex': return /^T([A-Z0-9.]+)F0:[A-Z0-9.]+F0$/.exec(symbol)?.[1] ?? null
    case 'bitrue': symbol = symbol.replace(/^E-/, ''); break
    case 'btse': symbol = symbol.replace(/PFC$/, ''); break
    case 'gemini': symbol = symbol.replace(/GUSDPERP$/, ''); break
    case 'kraken': case 'kraken-futures': symbol = symbol.replace(/^(?:PF|PI|FF|FI)_/, ''); break
    case 'kucoin': symbol = symbol.replace(/(USD[TC]?)M$/, '$1'); break
    case 'bitmex': symbol = symbol.replace(/[FGHJKMNQUVXZ]\d{2}$/, ''); break
  }
  symbol = symbol
    .replace(/[-_:/]?(?:\d{8}|\d{6}|\d{1,2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{2})$/, '')
    .replace(/[-_:/]?(?:PERPETUAL|PERP|SWAP)$/, '')
    .replace(/(\/[A-Z0-9]+):[A-Z0-9]+$/, '$1')
    .replace(/[-_:/]?(?:USDT|USDC|USD)$|[-_:/](?:BTC|ETH|EUR)$/, '')
    .replace(/[-_:/](?:SWAP|PERP)$/, '')
  return symbol
}

function derivativeAssets(registry, snapshots) {
  const spot = new Map()
  for (const market of registry.markets.values()) {
    if (market.kind !== 'cex' || (market.instrument ?? 'spot') !== 'spot' || !registry.assets.has(market.base)) continue
    // The wire pair preserves the venue's base label even for an explicit symbolMap alias.
    const key = market.id.slice(0, market.id.lastIndexOf('-'))
    if (!spot.has(key)) spot.set(key, market.base)
    else if (spot.get(key) !== market.base) spot.set(key, null)
  }

  const priced = new Map()
  for (const id of snapshots.keys()) {
    const asset = registry.assets.get(id)
    if (!(asset?.rank > 0)) continue
    const symbol = asset.symbol.toUpperCase(), rank = asset.rank
    const best = priced.get(symbol)
    if (!best || rank < best.rank) priced.set(symbol, { rank, id })
    else if (rank === best.rank) best.id = null
  }
  return ({ exchange, symbol }) => {
    const venue = registry.venues.get(exchange)
    const base = derivativeBase(venue, symbol)
    if (!base) return null
    const label = venue?.format?.aliases?.[base] ?? base
    const key = 'cex:' + (exchange === 'kraken-futures' ? 'kraken' : exchange) + ':' + label
    return spot.has(key) ? spot.get(key) : priced.get(label)?.id ?? null
  }
}

/** Sample-data shapes with explicit nulls for measurements the node hasn't seen. */
const UNDER_COVERED_TTL_MS = 15_000
// A book with more markets than this recounts in background slices and keeps serving the last count (owner node 12-03:
// ~273k markets, a recount on nearly every AgentHub status poll because the market count changes all the time).
const UNDER_COVERED_SYNC_MAX = 20_000

export class Queries {
  constructor(engine) {
    this.engine = engine
    this.coinByAsset = new Map()
    const tokens = engine.bundle?.tokens.tokens ?? []
    for (const [coin, members] of Map.groupBy(tokens.filter(t => t.coin), t => t.coin)) {
      const group = { key: 'coin:' + coin, kind: 'coin', collapse: true, coin, members,
        stable: members.some(t => t.category === 'stablecoin' || engine.registry.assets.get(t.id)?.stable) }
      for (const t of members) this.coinByAsset.set(t.id, group)
    }
    // Bridged copies joined only by bundle links share a Contracts list; they list as one row unless they are pegs.
    this.linkByAsset = new Map()
    for (const group of linkGroups(tokens)) for (const t of group.members) this.linkByAsset.set(t.id, group)
    this.records = new Map(tokens.map(t => [t.id, t]))
    // The signed chain records (name, family, explorer); the engine catalog keeps only what sources need.
    this.chainRecords = new Map((engine.bundle?.chains ?? []).map(c => [c.id, c]))
    this.cache = null
    trackVenueVolumes(engine)
  }
  /** "Ethereum", "TRON", "Arbitrum One": a chain id as its signed short name. */
  chainName(id) {
    return chainLabel(this.chainRecords.get(id) ?? this.engine.registry.chains.get(id), id)
  }
  /** The signed coin group or link set of an asset (for its Contracts list). */
  groupOf(id) {
    return this.coinByAsset.get(id) ?? this.linkByAsset.get(id)
  }
  get snapshots() {
    const { book } = this.engine
    return book.readSnapshots ?? book.snapshots
  }
  /** The group an asset lists under as one row. */
  listGroup(id) {
    const group = this.groupOf(id)
    return group?.collapse ? group : undefined
  }
  /**
   * A group's cap: the signed coin's counted-once cap, else its largest member cap (bridged supply is escrowed).
   * An escrow-backed deployment holds only the bridged share, so its own cap never stands in for the coin's.
   */
  groupCap(group, snapshots = this.snapshots) {
    if (group.kind === 'coin') {
      const cap = this.coinValue(group, snapshots).cap
      if (cap != null) return cap
    }
    // A member priced far from its group is a broken read, not the coin's value: a Base FLUX row at 1e10 times the
    // price gave the linked group a $2e17 cap and rank 1 (11-28). Only members within MEMBER_PRICE_FACTOR of the group's
    // reference price count: the median member price, or with two members the one with more 24 h volume.
    const priced = group.members.map(t => snapshots.get(t.id)).filter(p => p?.price > 0)
    const price = priced.length >= 3
      ? priced.map(p => p.price).sort((a, b) => a - b)[priced.length >> 1]
      : priced.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0))[0]?.price
    let best = null
    for (const t of group.members) {
      if (t.coinSupply === 'escrow-backed') continue
      const snapshot = snapshots.get(t.id)
      const cap = snapshot?.marketCap
      if (price > 0 && !(snapshot?.price / price <= MEMBER_PRICE_FACTOR && snapshot?.price / price >= 1 / MEMBER_PRICE_FACTOR)) continue
      if (cap != null && (best == null || cap > best)) best = cap
    }
    return best
  }
  /**
   * Per book refresh: live markets per asset, the representative order and the display ranks. The registry ranks
   * deployments by their own cap; a group takes one rank by its group cap and the ranks behind it close up.
   */
  derived() { return finishSteps(this.derivedSteps()) }
  *derivedSteps() {
    const { book, registry, clock } = this.engine
    const snapshots = this.snapshots
    if (this.cache?.snapshots === snapshots) return this.cache
    const cutoff = clock() - MARKET_POLICY.maxPriceAge
    const live = new Map()
    let n = 0
    for (const p of book.marketPrices.values()) {
      if (p.at >= cutoff) live.set(p.base, (live.get(p.base) ?? 0) + 1)
      if (++n % 256 === 0) yield
    }
    const order = representativeOrder(id => live.get(id) ?? 0, id => this.records.get(id),
      id => registry.assets.get(id)?.supply)
    // Signed fixed ranks stay where they are; the others are numbered around them, as the registry does.
    const fixed = registry.fixedRanks ?? new Map(), reserved = new Set(fixed.values())
    const units = new Map()
    for (const a of registry.assets.values()) {
      if (++n % 256 === 0) yield
      if (!(a.rank > 0)) continue
      const group = this.listGroup(a.id), key = group?.key ?? a.id
      let unit = units.get(key)
      if (!unit) units.set(key, unit = { key, rank: a.rank, fixed: null,
        cap: group ? this.groupCap(group) : snapshots.get(a.id)?.marketCap ?? null })
      unit.rank = Math.min(unit.rank, a.rank)
      unit.listed ||= snapshots.get(a.id)?.visibility === 'live'
      if (fixed.has(a.id)) unit.fixed = Math.min(unit.fixed ?? Infinity, fixed.get(a.id))
    }
    // Only coins the list shows take a number, so it counts 1, 2, 3 without gaps. A hidden coin (dust, stale, a junk
    // token's supply x a thin pool price) keeps its registry rank for scheduling but shows none.
    const ranks = new Map()
    let rank = 0
    const ordered = yield* sortSlices([...units.values()], (a, b) => (b.cap ?? 0) - (a.cap ?? 0) || a.rank - b.rank)
    for (const unit of ordered) {
      if (++n % 256 === 0) yield
      if (unit.fixed != null) { ranks.set(unit.key, unit.fixed); continue }
      if (!unit.listed) { ranks.set(unit.key, null); continue }
      do rank++
      while (reserved.has(rank))
      ranks.set(unit.key, rank)
    }
    this.cache = { snapshots, live, order, ranks }
    return this.cache
  }
  /** The rank shown for an asset: its coin's rank for a group member. */
  displayRank(id, fallback = null) {
    const { ranks } = this.derived(), key = this.listGroup(id)?.key ?? id
    return ranks.has(key) ? ranks.get(key) : fallback
  }
  spark(id) {
    return this.engine.store
      .candles({ asset: id, tf: '1h', from: Math.max(0, this.engine.clock() - 7 * DAY), limit: 168 })
      .map((c) => +c.close)
  }
  /**
   * One row for a coin. `matched` are the member rows the list's filters selected: the row links to the best of them
   * (a chain filter links to that chain's member). Figures are the coin's: group price and cap, volume and
   * exchange counts summed over live members, change and trending from the representative.
   */
  coinRow(group, matched, showAll = true) {
    const { store, registry } = this.engine
    const { order } = this.derived()
    const byId = new Map(matched.map(r => [r.id, r]))
    const all = group.members.filter(t => registry.assets.has(t.id))
      .map(t => byId.get(t.id) ?? store.getAsset(t.id)).filter(Boolean)
    const live = all.filter(r => r.visibility === 'live')
    const pool = live.length ? live : all
    const first = (rows) => rows.slice().sort((a, b) => order(a.id, b.id))[0]
    const rep = first(pool) ?? matched[0]
    const eligible = showAll ? matched : matched.filter(r => r.visibility === 'live')
    const target = first(eligible.length ? eligible : matched)
    const base = this.token(rep)
    const sum = (rows, read) => rows.reduce((n, r) => (read(r) == null ? n : (n ?? 0) + Number(read(r))), null)
    let price = base.price, trust = rep.trust
    if (group.kind === 'coin') {
      const quote = this.coinValue(group).price
      if (quote) ({ price, trust } = quote)
    }
    return {
      ...base,
      id: target.id, chain: target.chain, address: target.address,
      visibility: showAll ? bestState(matched.map(r => r.visibility)) : 'live',
      staleSince: target.staleSince ?? null,
      price, priceReal: price, trust,
      marketCap: this.groupCap(group),
      volume24h: sum(pool, r => r.volume24h),
      exchanges: sum(pool, r => r.exchanges),
      views: sum(all, r => r.views),
      rank: this.displayRank(rep.id, rep.rank ?? null),
      chains: [...new Set(pool.slice().sort((a, b) => order(a.id, b.id)).map(r => r.chain))],
      sources: { agents: Math.max(0, ...pool.map(r => r.agents ?? 0)), exchanges: sum(pool, r => r.exchanges) ?? 0,
        pools: sum(pool, r => this.snapshots.get(r.id)?.why.pools) ?? 0 },
      representative: rep.id,
      group: group.kind,
      members: all.length,
    }
  }
  /**
   * Ranked asset lists with one row per coin. Counters cover the collapsed list. By default only live rows are read;
   * the hidden counters start from the store's per-asset counts and are corrected for the members of collapsed groups.
   */
  marketList(options = {}) { return finishSteps(this.marketListSteps(options, false)) }

  // A sliced list on a busy node can take tens of seconds: its slices queue behind the price-book rebuild, and it
  // starts again whenever a rebuild publishes before it finishes (owner node 12-03: Markets and Movers 35-39 s on
  // every new book generation). A request therefore gets the fresh list when it is ready within LIST_WAIT_MS, and
  // otherwise the last finished list for the same view while it is at most LIST_STALE_MS old; the fresh one keeps
  // building and replaces it.
  marketListAsync(options = {}) {
    this.pendingLists ??= new Map()
    this.lastLists ??= new Map()
    const { now, ...params } = options
    const key = JSON.stringify(params)
    if (params.tab !== 'watch') {
      const recent = this.lastLists.get(key), full = this.fullLists?.get(this.listKey(params))
      const fresh = this.listFreshMs ?? LIST_FRESH_MS
      // Fresh in wall time and in the node's clock (visibility and the 24 h figures follow `now`).
      const young = e => e && Date.now() - e.at < fresh && (now == null || e.now == null || Math.abs(now - e.now) < fresh)
      if (young(recent)) return Promise.resolve(recent.result)
      if (young(full)) return Promise.resolve(this.listPage(full.list, params))
    }
    let pending = this.pendingLists.get(key)
    if (!pending) {
      pending = this.readMarketList(options).then(result => {
        if (params.tab !== 'watch') {
          this.lastLists.delete(key)
          if (this.lastLists.size >= LIST_KEEP) this.lastLists.delete(this.lastLists.keys().next().value)
          this.lastLists.set(key, { result, at: Date.now(), now })
        }
        return result
      }).finally(() => this.pendingLists.delete(key))
      this.pendingLists.set(key, pending)
    }
    let last = this.lastLists.get(key)
    // 12-03: a list older than LIST_STALE_MS used to wait for the new build; on a large node that took up to a minute.
    if (!last || Date.now() - last.at > LIST_SERVE_MAX_MS) {
      const full = params.tab !== 'watch' && this.fullLists?.get(this.listKey(params))
      if (!full || Date.now() - full.at > LIST_SERVE_MAX_MS) return pending
      last = { result: this.listPage(full.list, params), at: full.at }
    }
    let timer
    const waited = new Promise(resolve => { timer = setTimeout(resolve, LIST_WAIT_MS, last.result) })
    return Promise.race([pending.catch(() => last.result), waited]).finally(() => clearTimeout(timer))
  }

  /** The cache key of a list without its page: filters, sort and order (as marketListSteps computes it). */
  listKey(options) {
    const { sort, order } = listOrder(options)
    const { offset, limit, now, ...filters } = options
    return JSON.stringify({ ...filters, sort, order })
  }
  /** One page of a finished list: about 100 rows, cheap enough to answer at once. */
  listPage(list, { offset = 0, limit = 100 } = {}) {
    const items = list.rows.slice(offset, offset + limit).map(({ row, spark }) => ({ ...(typeof row === 'function' ? row() : row), spark7d: this.spark(spark) }))
    return { items, total: list.rows.length, hidden: { ...list.hidden } }
  }
  /** Build the default Markets tabs now and every LIST_WARM_MS, one after another, in slices. */
  warmLists({ intervalMs = LIST_WARM_MS } = {}) {
    if (this.warmTimer) return
    const run = async () => {
      for (const tab of LIST_WARM_TABS) {
        if (this.warmStopped) return
        try { await this.marketListAsync({ tab, limit: 100, offset: 0 }) } catch {}
      }
    }
    this.warming = run()
    this.warmTimer = setInterval(() => { this.warming = run() }, intervalMs)
    this.warmTimer.unref?.()
  }
  stopWarming() { this.warmStopped = true; clearInterval(this.warmTimer) }

  async readMarketList(options) {
    const { book } = this.engine
    // The first try uses one book generation. A rebuild during it restarts the build once; the second try finishes even
    // if prices move again (12-03 owner node: rebuilds outpaced list builds and Trending never loaded). The scan reads each
    // asset once in id order, so such a list only mixes rows from two consecutive rebuilds.
    for (let attempt = 0; ; attempt++) {
      const snapshots = book.refresh()
      const result = await runSliced(this.marketListSteps(options, true, snapshots, attempt === 0))
      if (result) return result
    }
  }

  *marketListSteps(options = {}, sliced = true, snapshots = this.engine.book.refresh(), strict = true) {
    const tab = options.tab ?? 'all'
    const { sort, order } = listOrder(options)
    const { offset = 0, limit = 100, now, ...filters } = options
    const key = JSON.stringify({ ...filters, sort, order })
    if (this.lists?.snapshots !== snapshots) this.lists = { snapshots, entries: new Map() }
    const cache = this.lists.entries
    let list = tab !== 'watch' && cache.get(key)
    if (!list) {
      const steps = this.collapsedListSteps({ ...filters, now, tab, sort, order }, sliced)
      for (;;) {
        const step = steps.next()
        if (step.done) { list = step.value; break }
        if (sliced) yield
        // The paged scan must use one complete book generation.
        if (strict && this.snapshots !== snapshots) return
      }
      if (tab !== 'watch') {
        if (cache.size >= 16) cache.delete(cache.keys().next().value)
        cache.set(key, list)
        this.fullLists ??= new Map()
        this.fullLists.delete(key)
        if (this.fullLists.size >= LIST_FULL_KEEP) this.fullLists.delete(this.fullLists.keys().next().value)
        this.fullLists.set(key, { list, at: Date.now(), now })
      }
    }
    const items = []
    for (const { row, spark } of list.rows.slice(offset, offset + limit)) {
      items.push({ ...(typeof row === 'function' ? row() : row), spark7d: this.spark(spark) })
      if (sliced) yield
      if (strict && this.snapshots !== snapshots) return
    }
    return { items, total: list.rows.length, hidden: { ...list.hidden } }
  }

  *collapsedListSteps(options, sliced) {
    const { store } = this.engine
    const { tab, sort, order } = options
    const hiding = !['watch', 'nfts'].includes(tab)
    const showAll = !hiding || options.include === 'hidden'
    // Validate ordering before taking any slices, as store.listMarkets does.
    if (!['rank', 'symbol', 'name', 'views', 'price', 'change1h', 'change24h', 'change7d', 'volume24h', 'marketCap',
      'fdv', 'trending'].includes(tab === 'nfts' && sort === 'floor' ? 'price' : sort) || !['asc', 'desc'].includes(order)) {
      throw new RangeError('Unknown markets sort')
    }
    const rows = sliced ? store.scanMarketRows(options) : store.listMarkets({ ...options, offset: 0, limit: ALL_ROWS })
    const units = new Map(), matching = new Set()
    const hidden = showAll || sliced ? { stale: 0, unconfirmed: 0, dust: 0 } : { ...store.marketCounts(options).hidden }
    let n = 0
    for (const row of rows) {
      if (!row) { yield; continue }
      if (++n % 128 === 0) yield
      const group = this.listGroup(row.id), key = group?.key ?? row.id
      if (group && sliced && !showAll) matching.add(row.id)
      if (!showAll && row.visibility !== 'live') {
        if (sliced) hidden[row.visibility]++
        continue
      }
      if (!units.has(key)) units.set(key, { group, rows: [] })
      units.get(key).rows.push(row)
    }
    yield* this.derivedSteps()
    if (hiding && !showAll) yield* this.correctHidden(options, units, hidden, sliced ? matching : undefined)
    const listed = []
    const field = sort === 'price' ? 'priceReal' : sort
    for (const { group, rows: matched } of units.values()) {
      if (++n % 128 === 0) yield
      const state = bestState(matched.map(r => r.visibility)) ?? 'unconfirmed'
      if (group) {
        const row = this.coinRow(group, matched, showAll)
        if (!tabMatches(tab, row)) continue
        if (hiding && state !== 'live') hidden[state]++
        listed.push({ sortBy: { id: row.id, [field]: sort === 'price' ? row.price : row[sort] }, row, spark: row.representative })
        continue
      }
      const row = matched[0]
      if (hiding && showAll && state !== 'live') hidden[state]++
      const value = sort === 'rank' ? this.displayRank(row.id, row.rank ?? null) : row[field] ?? (sort === 'price' ? row.price : null)
      listed.push({ sortBy: { id: row.id, [field]: value }, row: () => this.token(row), spark: row.id })
    }
    const compare = rowOrder(field, order)
    const ordered = sliced ? yield* sortSlices(listed, (a, b) => compare(a.sortBy, b.sortBy))
      : listed.sort((a, b) => compare(a.sortBy, b.sortBy))
    return { rows: ordered, hidden }
  }
  /** Correct the per-asset hidden counts for members of collapsed groups. */
  *correctHidden(options, units, hidden, matching) {
    const { store } = this.engine
    const groups = new Set()
    for (const group of new Set([...this.coinByAsset.values(), ...this.linkByAsset.values()])) if (group.collapse) groups.add(group)
    if (!groups.size) return
    if (!matching) {
      const candidates = new Set()
      for (const group of groups) for (const member of group.members) candidates.add(member.id)
      matching = store.rankedAssetIds({ ...options, include: 'hidden' }, candidates)
    }
    for (const group of groups) {
      yield
      const members = group.members.filter(t => matching.has(t.id))
      if (!members.length) continue
      const listed = units.get(group.key)
      const rows = members.filter(t => !listed?.rows.some(r => r.id === t.id)).map(t => store.getAsset(t.id)).filter(Boolean)
      for (const r of rows) if (r.visibility !== 'live') hidden[r.visibility]--
      if (listed || !rows.length) continue
      const figures = ['trending', 'gainers', 'losers'].includes(options.tab)
      if (!figures || tabMatches(options.tab, this.coinRow(group, rows, true)))
        hidden[bestState(rows.map(r => r.visibility)) ?? 'unconfirmed']++
    }
    for (const reason of Object.keys(hidden)) hidden[reason] = Math.max(0, hidden[reason])
  }
  /** Use independently priced, live members. Token supply is locally verified and expires independently of price. */
  coinValue(group, snapshots = this.snapshots) {
    const { registry, clock } = this.engine
    let price = null, supply = null
    const cutoff = clock() - MARKET_POLICY.maxPriceAge
    for (const t of group.members) {
      const p = snapshots.get(t.id)
      if (p?.visibility === 'live' && !p.why?.stale && p.at >= cutoff &&
          (p.trust === 'green' || p.trust === 'yellow') && p.price > 0 &&
          (!price || p.at > price.at || (p.at === price.at && (p.trust < price.trust ||
            (p.trust === price.trust && p.asset < price.asset))))) price = p
      const amount = registry.assets.get(t.id)?.supply
      if (t.coinSupply === 'issuance' && amount != null) supply = (supply ?? 0) + amount
    }
    return { price, cap: price && supply != null ? price.price * supply : null }
  }
  token(row, withSpark = false) {
    if (!row) return null
    const { book } = this.engine
    const current = book.snapshots.get(row.id)
    const group = this.coinByAsset.get(row.id)
    const spark = withSpark ? { spark7d: this.spark(row.id) } : {}
    return {
      ...row,
      ...spark,
      rank: row.kind === 'nft' ? row.rank : this.displayRank(row.id, row.rank ?? null),
      price: value(row.price),
      coin: group?.coin ?? row.id,
      coinMarketCap: group ? this.coinValue(group).cap : row.marketCap ?? null,
      chains: [row.chain],
      valuation: row.marketCap != null ? 'Market cap' : row.fdv != null ? 'FDV' : null,
      // The cap rests on the total supply while no circulating figure is known.
      capBasis: row.marketCap != null && this.engine.registry.assets.get(row.id)?.supply == null ? 'total' : null,
      sources: { agents: row.agents ?? 0, exchanges: row.exchanges ?? 0, pools: current?.why.pools ?? 0 },
      whyTrusted: current?.why ?? null,
      trustNote:
        row.trust === 'green'
          ? 'Confirmed'
          : current?.why.stale || (book.coldRead && row.visibility === 'stale')
            ? 'Stale'
            : row.trust === 'red'
              ? 'Sources disagree'
              : row.trust
                ? 'Few sources'
                : null,
    }
  }
  listedPrices(options) { return finishSteps(this.listedPriceSteps(options)) }
  *listedPriceSteps(options, snapshots = this.engine.book.refresh()) {
    const ids = this.engine.store.rankedAssetIds(options)
    const listed = []
    if (!ids.size) return listed
    let n = 0
    for (const p of snapshots.values()) {
      if (ids.has(p.asset)) listed.push(p)
      if (++n % 256 === 0) yield
    }
    return listed
  }
  global() { return finishSteps(this.globalSteps()) }
  async globalAsync() {
    const snapshots = this.engine.book.refresh()
    const result = await runSliced(this.globalSteps(snapshots))
    // The durable overlay may have published while the cold read was paging.
    return snapshots === this.snapshots ? result : runSliced(this.globalSteps())
  }
  *globalSteps(snapshots = this.engine.book.refresh()) {
    const { registry } = this.engine
    const all = yield* this.listedPriceSteps(undefined, snapshots)
    let marketCap = 0,
      volume24h = 0,
      stablecoins = 0,
      previous = 0,
      comparable = 0,
      marketCapAssets = 0
    const pegs = []
    const include = (cap, change) => {
      marketCap += cap
      marketCapAssets++
      if (change != null && change > -100) {
        comparable += cap
        previous += cap / (1 + change / 100)
      }
    }
    // Totals take only prices the node can stand behind: green, or yellow with two independent sources or for a
    // native coin or stablecoin. A red or single-source contract-token price matched by ticker (RAIN at $65 instead
    // of $0.0044, RLB at $71) once added $74T to the total. Excluded assets remain listed with their own caveat.
    const counted = (p) => {
      if (p.trust === 'green') return true
      if (p.trust !== 'yellow') return false
      const a = registry.assets.get(p.asset)
      return (p.why?.independentSources ?? 0) >= 2 || a?.address === 'native' || !!a?.stable
    }
    const coinCaps = new Map(), liquidCoins = new Map()
    let hasStableCap = false, n = 0
    for (const p of all) {
      if (++n % 256 === 0) yield
      const group = this.coinByAsset.get(p.asset)
      let cap = p.marketCap
      if (group) {
        if (!coinCaps.has(group)) {
          const result = this.coinValue(group, snapshots)
          coinCaps.set(group, result.cap)
          if (result.cap != null) {
            include(result.cap, result.price.change24h)
            if (group.stable) {
              stablecoins += result.cap
              hasStableCap = true
            }
          }
        }
        cap = coinCaps.get(group)
      }
      if (p.volume24h > 0) {
        const id = group?.coin ?? p.asset
        const volume = (liquidCoins.get(id)?.volume ?? 0) + p.volume24h
        liquidCoins.set(id, { volume, cap })
      }
      if (!counted(p)) continue
      if (!group && cap != null) include(cap, p.change24h)
      volume24h += p.volume24h ?? 0
      const a = registry.assets.get(p.asset)
      if (a?.stable) {
        if (!group && cap != null) { stablecoins += cap; hasStableCap = true }
        pegs.push({ asset: a.id, symbol: a.symbol, price: p.price })
      }
    }
    const dominance = (symbol) => {
      const cap = all.find(
        (p) => registry.assets.get(p.asset)?.symbol === symbol && p.asset.endsWith(':native')
      )?.marketCap
      return cap != null && marketCap ? (100 * cap) / marketCap : null
    }
    // Completeness of the total: the share of the 100 highest-volume priced assets that have a cap.
    const liquid = (yield* sortSlices([...liquidCoins.values()], (a, b) => b.volume - a.volume)).slice(0, 100)
    return {
      marketCap: marketCapAssets ? marketCap : null,
      marketCapChange24h: previous ? 100 * (comparable / previous - 1) : null,
      marketCapAssets,
      marketCapCoverage: liquid.length ? liquid.filter((p) => p.cap != null).length / liquid.length : null,
      volume24h: all.some((p) => p.volume24h != null) ? volume24h : null,
      stablecoins: hasStableCap ? stablecoins : null,
      btcDominance: dominance('BTC'),
      ethDominance: dominance('ETH'),
      gas: this.engine.store.reader
        .prepare("SELECT value FROM settings WHERE key LIKE 'engine-fee/%' ORDER BY key")
        .all()
        .map((r) => JSON.parse(r.value))
        .filter((r) => r.at >= this.engine.clock() - 600000),
      pegs,
    }
  }
  markets(options = {}) {
    const { book, store } = this.engine
    book.refresh()
    switch (options.tab) {
      case 'new': {
        const offset = options.offset ?? 0,
          limit = options.limit ?? 100
        const range = { ...options, offset: 0, limit: offset + limit }
        const now = this.engine.clock()
        if (options.include !== 'hidden') range.from = Math.max(0, range.from ?? 0, now - MARKET_POLICY.maxNewAge)
        return pageByAge([...store.newPools(range), ...store.newListings(range)].sort((a, b) => b.firstSeen - a.firstSeen),
          { ...options, limit }, now, MARKET_POLICY.maxNewAge, row => row.firstSeen).items
      }
      case 'exchanges':
        return this.exchangeList({ limit: 100, ...options }).items
      case 'derivatives':
        return this.derivativeList({ limit: 100, ...options }).items
      case 'categories':
        return page(this.categories(options), options)
      case 'chains':
        return page(this.chains(options), options)
      default:
        return this.marketList(options).items
    }
  }
  /**
   * An asset page. A group member answers for its coin: `coinGroup` holds the coin's figures, `contracts` every member and
   * `markets` the union of the members' markets. The top-level price, cap and supply stay the member's own.
   */
  detail(id) {
    const { store, book } = this.engine
    book.refresh()
    const row = store.getAsset(id)
    const token = this.token(row)
    if (!token) return null
    store.recordView(id)
    const group = this.listGroup(id)
    let coin = null
    if (group) {
      const c = this.coinRow(group, [row])
      coin = { kind: group.kind, coin: group.coin ?? null, name: c.name, symbol: c.symbol, price: c.price, trust: c.trust,
        marketCap: c.marketCap, volume24h: c.volume24h, change1h: c.change1h, change24h: c.change24h,
        change7d: c.change7d, exchanges: c.exchanges, members: c.members, representative: c.representative,
        chains: c.chains, rank: c.rank }
    }
    return {
      ...token,
      ...(coin && { chains: coin.chains }),
      coinGroup: coin,
      contracts: this.contracts(id),
      markets: this.assetMarkets(id),
      spark7d: this.spark(id),
    }
  }
  /**
   * Every deployment that represents the asset, representative first: chain, address, explorer page and role.
   * A standalone token has one entry; a standalone native coin has none.
   */
  contracts(id) {
    const { registry } = this.engine
    const group = this.groupOf(id)
    if (!group && id.endsWith(':native')) return []
    const { order } = this.derived()
    const ids = group ? group.members.map(t => t.id).filter(m => m === id || registry.assets.has(m)).sort(order) : [id]
    const symbol = this.records.get(ids[0])?.symbol ?? registry.assets.get(ids[0])?.symbol
    return ids.map(m => {
      const chainId = m.slice(0, m.indexOf(':')), chain = this.chainRecords.get(chainId), record = this.records.get(m)
      return { id: m, chain: chainId, chainName: this.chainName(chainId), address: m.slice(m.indexOf(':') + 1),
        symbol: record?.symbol ?? registry.assets.get(m)?.symbol ?? null, explorer: explorerUrl(record, chain, m),
        role: contractRole(record, group, symbol), current: m === id }
    })
  }
  /** Markets of an asset, or of every member of its coin. `member` names the deployment each market binds to. */
  assetMarkets(id) {
    const { book, registry } = this.engine
    book.refresh()
    const ids = new Set(this.listGroup(id)?.members.map(t => t.id) ?? [])
    ids.add(id)
    return [...registry.markets.values()]
      .filter((m) => ids.has(m.base) || ids.has(m.quote))
      .map((m) => {
        const p = book.marketPrices.get(m.id)
        return {
          ...m,
          member: ids.has(m.base) ? m.base : m.quote,
          price: p?.price ?? null,
          at: p?.at ?? null,
          reporters: p?.agents.length ?? 0,
          baseVol24h: p?.baseVolume ?? null,
          volume24h: marketUsdVolume(p, book.snapshots),
          // volume-guard.js: the reported number stays; it is not counted, and the reason says why.
          volumeSuspect: book.volumeSuspects.get(m.id) ?? null,
        }
      })
      .sort(volumeOrder)
  }
  /** Search exposes hidden assets; a coin answers once, linked to the best member the query matched. */
  search(query, options = {}) {
    this.engine.book.refresh()
    const offset = options.offset ?? 0, limit = options.limit ?? 100
    const rows = this.engine.store.searchAssets(query, { offset: 0, limit: Math.min(1000, (offset + limit) * 20) })
    const units = new Map()
    for (const row of rows) {
      const group = this.listGroup(row.id), key = group?.key ?? row.id
      if (!units.has(key)) units.set(key, { group, rows: [] })
      units.get(key).rows.push(row)
    }
    return [...units.values()]
      .map(({ group, rows: matched }) => (group ? this.coinRow(group, matched) : this.token(matched[0])))
      .sort(rowOrder('rank', 'asc'))
      .slice(offset, offset + limit)
  }
  exchangeList(options = {}) {
    const { book, clock } = this.engine, now = clock()
    const rows = exchangeRows(this.engine, now).filter(row => !options.kind || row.kind === options.kind.toUpperCase())
    const latest = new Map()
    for (const m of book.marketPrices.values()) latest.set(m.exchange, Math.max(latest.get(m.exchange) ?? 0, m.at))
    return pageByAge(rows, options, now, MARKET_POLICY.maxPriceAge, row => latest.get(row.id))
  }
  exchanges(options) {
    return this.exchangeList(options).items
  }
  derivativeList(options = {}) {
    const { store, registry, book, clock } = this.engine
    const rows = store.reader
      .prepare(
        `SELECT d.*, CASE WHEN h.value>0 THEN (d.openInterest/h.value-1)*100 END AS oiChange24h,
      'provider units' AS openInterestUnit FROM engine_derivatives d LEFT JOIN engine_interest_history h
      ON h.exchange=d.exchange AND h.symbol=d.symbol AND h.hour=d.at-d.at%3600000-86400000
      ORDER BY d.exchange,d.symbol`
      )
      .all()
    const result = pageByAge(rows, options, clock(), MARKET_POLICY.maxPriceAge, row => row.at)
    if (result.items.length) {
      const resolve = derivativeAssets(registry, book.refresh())
      result.items = result.items.map(row => ({ ...row, asset: resolve(row) }))
    }
    return result
  }
  derivatives(options) {
    return this.derivativeList(options).items
  }
  categories({ include, now } = {}) {
    const { registry, book } = this.engine
    const groups = new Map(), counted = new Set(), listed = this.listedPrices({ include, now })
    const shown = new Set(listed.map(p => p.asset)), { order } = this.derived()
    for (const p of listed) {
      const a = registry.assets.get(p.asset),
        name = a?.category
      if (!name) continue
      // A coin counts once with its group cap and its list row's name and change (the representative member), as in
      // the markets list and the Stablecoins figure. Per deployment, USDT (Ethereum, BNB Chain, ...) was named twice in
      // "top" and a hidden deployment (Tron USDT, $91B) dropped out of the sum: Stablecoins came out below USDT alone.
      const group = this.listGroup(p.asset)
      if (group && counted.has(group)) continue
      if (group) counted.add(group)
      const rep = group ? group.members.map(t => t.id).filter(id => shown.has(id)).sort(order)[0] ?? p.asset : p.asset
      const cap = (group ? this.groupCap(group) : p.marketCap) ?? 0
      if (!groups.has(name)) groups.set(name, { name, marketCap: 0, top: [], items: [] })
      const g = groups.get(name)
      g.marketCap += cap
      g.items.push({ symbol: registry.assets.get(rep)?.symbol ?? a.symbol, cap, change: this.snapshots.get(rep)?.change24h ?? p.change24h })
    }
    return [...groups.values()]
      .map(({ name, marketCap, items }) => {
        const known = items.filter((i) => i.change != null && i.change > -100)
        const prior = known.reduce((n, i) => n + i.cap / (1 + i.change / 100), 0)
        return {
          name,
          marketCap,
          change24h: prior ? (known.reduce((s, i) => s + i.cap, 0) / prior - 1) * 100 : null,
          // Unrelated tokens can share a ticker: the three largest distinct names.
          top: [...new Set(items.sort((a, b) => b.cap - a.cap).map((i) => i.symbol))].slice(0, 3),
        }
      })
      .sort((a, b) => b.marketCap - a.marketCap)
  }
  /** Every bundle chain, busiest first, with what this node knows about it so far. */
  chains({ include, now } = {}) {
    const { book, registry, store, clock } = this.engine
    book.refresh()
    const ids = store.rankedAssetIds({ include, now })
    const volumes = new Map(),
      tokens = new Map()
    for (const p of book.marketPrices.values())
      if (p.kind === 'dex' && ids.has(p.base)) {
        const usd = marketUsdVolume(p, book.snapshots) ?? 0
        volumes.set(p.chain, (volumes.get(p.chain) ?? 0) + usd)
      }
    for (const a of registry.assets.values())
      if (a.chain && ids.has(a.id) && this.snapshots.has(a.id)) tokens.set(a.chain, (tokens.get(a.chain) ?? 0) + 1)
    const pools = new Map()
    const savedPools = store.reader.prepare('SELECT chain,pool,firstSeen FROM pools');
    for (const p of savedPools.iterate()) {
      const market = registry.markets.get('dex:' + p.chain + ':' + p.pool)
      if (market ? !ids.has(market.base) : include !== 'hidden') continue
      if (!pools.has(p.chain)) pools.set(p.chain, { pools: 0, newPools24h: 0 })
      const group = pools.get(p.chain)
      group.pools++
      if (p.firstSeen >= clock() - DAY) group.newPools24h++
    }
    const fees = new Map(
      store.reader
        .prepare("SELECT key,value FROM settings WHERE key LIKE 'engine-fee/%'")
        .all()
        .map((r) => [r.key.slice('engine-fee/'.length), JSON.parse(r.value)])
        .filter(([, f]) => f.at >= clock() - 600000)
    )
    return [...registry.chains.values()]
      .map((c) => {
        const native = this.snapshots.get(c.id + ':native')
        return {
          chain: c.id,
          name: c.name ?? c.id,
          family: c.family ?? null,
          pools: pools.get(c.id)?.pools ?? 0,
          newPools24h: pools.get(c.id)?.newPools24h ?? 0,
          dexVolume24h: volumes.get(c.id) ?? 0,
          tokens: tokens.get(c.id) ?? 0,
          nativePrice: native && ids.has(native.asset) ? native.price : null,
          gas: fees.get(c.id)?.value ?? null,
        }
      })
      .sort(
        (a, b) =>
          b.dexVolume24h - a.dexVolume24h || b.pools - a.pools || b.tokens - a.tokens || a.name.localeCompare(b.name)
      )
  }
  *underCoveredSteps(now) {
    const { registry, book, scheduler } = this.engine
    let underCovered = registry.markets.size, n = 0
    const items = registry.markets.size
    const candidates = book.coverageCandidates?.(now) ?? registry.markets.keys()
    for (const id of candidates) {
      if (++n % 512 === 0) yield
      const market = registry.markets.get(id)
      if (!market) continue
      const target = coverageTarget(registry.marketRank(market), scheduler.targets)
      if (book.coverage(id, target.window, now) >= target.count) underCovered--
    }
    return { at: now, underCovered, items }
  }

  network() {
    const { store, registry, book, clock, budget, scheduler, transport } = this.engine
    const now = clock(),
      db = store.reader
    const counts = db
      .prepare(
        `SELECT count(*) AS harnessesSeen24h,
      max(at) AS lastUpdate FROM store_reporters_seen WHERE at>=?`
      )
      .get(now - DAY)
    if (store.evidence) {
      const seen = db.prepare('SELECT at FROM store_reporters_seen WHERE reporter=?')
      for (const row of store.evidence.pendingReporters(now - DAY)) {
        if ((seen.get(row.reporter)?.at ?? -Infinity) < now - DAY) counts.harnessesSeen24h++
        counts.lastUpdate = Math.max(counts.lastUpdate ?? 0, row.at)
      }
    }
    // Walking every market costs ~160 ms on a large node, and each open dashboard polls this (profile 11-30: 14% of the
    // main thread, dashboards slow to load). Book coverage itself only refreshes every 15 s, so count at most that often.
    let cached = this.underCoveredCache
    const due = !cached || now - cached.at >= UNDER_COVERED_TTL_MS || now < cached.at
    const inline = registry.markets.size <= (this.underCoveredSyncMax ?? UNDER_COVERED_SYNC_MAX)
    if (!cached || inline && (due || cached.items !== registry.markets.size)) {
      cached = this.underCoveredCache = finishSteps(this.underCoveredSteps(now))
    } else if (due && !this.underCoveredRun) {
      this.underCoveredRun = runSliced(this.underCoveredSteps(now))
        .then(result => { this.underCoveredCache = result }, () => {})
        .finally(() => { this.underCoveredRun = null })
    }
    const { underCovered } = cached
    return {
      ...counts,
      myReportsPerHour: store.reportsSince(transport.publicKey, now - 3_600_000),
      droppedUnproven1h: book.unprovenIngest.dropped1h(now),
      harnessesOnline: transport.peerCount() + 1,
      myBudgetUsed: budget.used / budget.limit,
      storageUsedMB: db
        .prepare('SELECT page_count*page_size/(1024.0*1024) AS n FROM pragma_page_count,pragma_page_size')
        .get().n + store.observationFileBytes() / 1024 ** 2,
      storageFileBytes: store.fileBytes() + store.observationFileBytes(),
      storageCapMB: store.limits.storeBudgetMB,
      coverage: { underCovered, items: registry.markets.size },
    }
  }
}
