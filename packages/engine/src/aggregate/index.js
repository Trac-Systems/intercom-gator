import { medianPrice, multiplyPrice } from './decimal.js'
import { coverageTarget } from '../scheduler/index.js'
import { CONTRACT_REFERENCE_FRESH_MS, describeSplit, isAddressProvider, splitCollisions, splitContractMarkets, SOURCE_SPLIT_FACTOR, SPLIT_FACTOR,
  venueLabel, venueQuoteLabel } from './collisions.js'
import { MARKET_POLICY } from '../../../store/src/markets.js'
import { HYPEREVM_FULL_SUPPLY } from '../sources/supply-hyperliquid.js'

// A cap from the total supply (no circulating figure) must be one the market can carry: at most this multiple of the
// asset's 24 h volume. Pre-mints, bridge escrows or a treasury holding most of the supply can sit on any chain; they
// give a total-based cap thousands of times the turnover (UBTC: $1.3T on a few million a day). Measured and reported
// circulating figures are not subject to it. Live 11-19: real total-based caps ran 3-700x volume, BTC 77x.
export const TOTAL_CAP_VOLUME_MULTIPLE = 2000

/** Supply behind a market cap: circulating, else the total where the total is real issuance. HyperEVM tokens linked
 * to HyperCore mint their whole HyperCore supply to the system address, so their totalSupply() is not issuance
 * (UBTC ranked first at $1.3T on it). */
export function capSupply(asset) {
  if (asset?.supply != null) return asset.supply
  if ((asset?.chain ?? String(asset?.id).split(':')[0]) === 'hyperevm' && !HYPEREVM_FULL_SUPPLY.has(asset.id)) return null
  return asset?.totalSupply ?? null
}
/** The cap, or null when it rests on the total supply (or on total minus burn, only an upper bound on circulation)
 * and exceeds what the 24 h volume can carry. 11-29: a BSC ACE contract with 3.9e22 minted tokens ranked above BTC. */
export function totalCapCheck(asset, cap, volume24h) {
  if (!(cap > 0)) return null
  // A stablecoin's cap is its supply at about $1, so an upper bound cannot inflate it through the price.
  if (asset?.supply != null && (!asset.supplyUpperBound || asset.stable)) return cap
  return volume24h > 0 && cap <= TOTAL_CAP_VOLUME_MULTIPLE * volume24h ? cap : null
}

/** Average the two central values when cumulative weight lands exactly at half. */
export function weightedMedian(entries) {
  const values = entries
    .filter(({ value, weight }) => Number.isFinite(value) && Number.isFinite(weight) && weight > 0)
    .sort((a, b) => a.value - b.value)
  if (!values.length) return null
  const half = values.reduce((total, item) => total + item.weight, 0) / 2
  let sum = 0
  for (const [i, item] of values.entries()) {
    sum += item.weight
    if (sum === half && values[i + 1]) return item.value / 2 + values[i + 1].value / 2
    if (sum >= half) return item.value
  }
}

// Keep the combined provisional weight strictly below the locally supported weight.
// An exact half would average a trusted price with an arbitrarily distant price.
function capUnproven(entries) {
  let supported = 0, provisional = 0
  for (const entry of entries) {
    if (entry.proven) supported += entry.weight
    else provisional += entry.weight
  }
  if (!supported || provisional <= supported / 2) return entries
  const scale = supported / 2 / provisional
  return entries.map(entry => entry.proven ? entry : { ...entry, weight: entry.weight * scale })
}

// No venue may carry more than a third of the median's weight once four or more venues report: HTX's FUN/USDT turnover
// (another listing at $0.0019) outweighed nine venues at $0.0121 and set FUN's price. Water-filling: capped venues
// share the cap of the final total, so the bound holds after the scaling.
const VENUE_SHARE = 1 / 3
function capVenues(entries, weights) {
  const venueOf = e => (e.market.kind === 'dex' ? e.market.id : e.market.exchange) ?? e.market.id
  const sums = new Map()
  entries.forEach((e, i) => sums.set(venueOf(e), (sums.get(venueOf(e)) ?? 0) + weights[i].weight))
  if (sums.size < 4) return weights
  const scale = new Map([...sums.keys()].map(v => [v, 1]))
  for (let round = 0; round < 8; round++) {
    const total = [...sums].reduce((n, [v, w]) => n + w * scale.get(v), 0)
    if (!(total > 0)) return weights
    let changed = false
    for (const [v, w] of sums) {
      const capped = w * scale.get(v)
      if (capped > total * VENUE_SHARE * (1 + 1e-9)) { scale.set(v, scale.get(v) * total * VENUE_SHARE / capped); changed = true }
    }
    if (!changed) break
  }
  return weights.map((w, i) => scale.get(venueOf(entries[i])) === 1 ? w : { ...w, weight: w.weight * scale.get(venueOf(entries[i])) })
}

/** Prices are compared for the 1% (yellow) and 3% (red) lines only when read within this time of each other, the same
 * +-30 s as a peer spot check: reads minutes apart made a real move look like disagreement (owner node 11-20: ETH yellow
 * on a calm market after a 1.5% move, then RED with no market cap during a 4% fall, from a 10-minute-old peer read). */
export const ALIGN_MS = 30_000
/** Share of the core weight from which one market's internal spread can decide the 1% and 3% lines. */
const MATERIAL_SHARE = 0.01

/** rows contains the latest sample per distinct, eligible reporter for this market. */
/**
 * Reporters of one market can be reading different instruments: peers through v0.1.13 mapped WEEX's XBT token
 * ($0.00006) onto its BTC/USDT market. Rows more than SPLIT_FACTOR apart are not a disagreement about one price.
 * Keep the group holding this node's own fresh read, else the one with more proven reporters, else more reporters;
 * an even split withholds the market for this round instead of guessing.
 */
function oneInstrument(rows, now, window) {
  if (rows.length < 2) return rows
  const sorted = [...rows].sort((a, b) => Number(a.price) - Number(b.price))
  const groups = [[sorted[0]]]
  for (let i = 1; i < sorted.length; i++) {
    if (Number(sorted[i].price) > Number(sorted[i - 1].price) * SPLIT_FACTOR) groups.push([])
    groups.at(-1).push(sorted[i])
  }
  if (groups.length === 1) return rows
  const score = (group) => [
    group.some((r) => r.own && r.srcTs >= now - window) ? 1 : 0,
    new Set(group.filter((r) => r.proven).map((r) => r.reporter)).size,
    new Set(group.map((r) => r.reporter)).size,
  ]
  const ranked = groups.map((group) => ({ group, score: score(group) }))
    .sort((a, b) => b.score[0] - a.score[0] || b.score[1] - a.score[1] || b.score[2] - a.score[2])
  const [best, next] = ranked
  if (best.score.every((n, i) => n === next.score[i])) return []
  const kept = new Set(best.group)
  return rows.filter((r) => kept.has(r))
}

export function marketMedian(market, rows, now) {
  if (!rows.length) return null
  const { window } = coverageTarget(market.rank)
  const at = rows.reduce((n, row) => Math.max(n, row.srcTs), 0)
  const cutoff = at >= now - window ? now - window : at - window
  const recent = oneInstrument(rows.filter((r) => r.srcTs >= cutoff && r.weight > 0), now, window)
  if (!recent.length) return null
  const own = recent.find(r => r.own && r.srcTs >= now - window)
  const proven = recent.filter(r => r.proven)
  const weights = capUnproven(recent)
  const priceText = own?.price ?? medianPrice(weights.map(r => ({ value: r.price, weight: r.weight })))
  // A state snapshot with no locally sampled swaps has a price but no measured turnover.
  // Use the fresh proven peers that observed activity in that pool, counting each reporter once.
  const peerTurnover = own && market.kind === 'dex' && own.quoteVol24hUsd == null && Number(own.baseVol24h) === 0
    ? proven.filter(r => Number(r.baseVol24h) > 0 || Number(r.quoteVol24hUsd) > 0) : []
  const volume = field => {
    if (own && !peerTurnover.length) return own[field] == null ? null : Number(own[field])
    const measured = (peerTurnover.length ? peerTurnover : recent).filter(r => r[field] != null)
    if (proven.length && !measured.some(r => r.proven)) return null
    return weightedMedian(capUnproven(measured).map(r => ({ value: Number(r[field]), weight: r.weight })))
  }
  const price = Number(priceText)
  if (!(price > 0)) return null
  // Disagreement is measured among own/proven reporters when the market has them, so an unproven key cannot turn
  // a locally checked market red with one invented price (it still triggers a spot check elsewhere).
  const judged = proven.length ? proven : recent
  const extremes = judged.reduce(
    ([low, high], r) => [Math.min(low, +r.price), Math.max(high, +r.price)],
    [Infinity, 0]
  )
  let aligned = 0
  for (let i = 0; i < judged.length; i++)
    for (let j = i + 1; j < judged.length; j++)
      if (Math.abs(judged[i].srcTs - judged[j].srcTs) <= ALIGN_MS)
        aligned = Math.max(aligned, Math.abs(judged[i].price - judged[j].price) / price)
  return {
    ...market,
    at,
    window,
    price,
    priceText,
    baseVolume: volume('baseVol24h'),
    usdVolume: volume('quoteVol24hUsd'),
    agents: recent.map((r) => r.reporter),
    provenAgents: proven.map(r => r.reporter),
    ownFresh: !!own,
    spread: (extremes[1] - extremes[0]) / price,
    alignedSpread: aligned,
  }
}

// The entries carrying the central weight: drop the lowest- and highest-priced entries while each tail stays within
// 10% of the total weight. One thin or mislabeled market cannot turn a widely traded asset red; a disagreement
// between substantial markets still does. With at most two entries nothing is dropped.
function coreEntries(entries, weights) {
  const core = new Set(entries)
  if (entries.length <= 2) return core
  const total = weights.reduce((sum, w) => sum + w.weight, 0)
  if (!(total > 0)) return core
  const order = entries.map((e, i) => i).sort((a, b) => entries[a].price - entries[b].price)
  for (const indices of [order, [...order].reverse()]) {
    let dropped = 0
    for (const i of indices) {
      if (core.size <= 1 || dropped + weights[i].weight > total * 0.1) break
      dropped += weights[i].weight
      core.delete(entries[i])
    }
  }
  return core
}

// A market of the same project far from where the others agree (a one-sided or stale book: HTX CTX/USDT printed
// $0.54 between bid 0.38 and ask 0.70 while Coinbase and Gemini traded $0.37) leaves the price, volume and trust when
// at least two independent sources agree within 3% of the median, carry two thirds of its weight and outnumber the
// outlying sources two to one. Half the venues lagging a real move is a disagreement, not an outlier. Only CEX
// tickers outside the bundle symbolMap qualify, and only below the 10× split: pools and pinned markets carry the
// token's identity, and a 10× gap stays with the collision guard.
const OUTLIER_FACTOR = 1.1
function outliers(used, weights, price, pinned = () => false) {
  if (used.length < 3) return null
  const sourceOf = e => (e.market.kind === 'dex' ? e.market.id : e.market.exchange) ?? e.market.id
  const agree = new Set(), out = new Set(), outSources = new Set()
  let total = 0, agreeing = 0
  used.forEach((e, i) => {
    total += weights[i].weight
    if (Math.abs(e.price / price - 1) <= 0.03 + 1e-12) {
      agreeing += weights[i].weight
      agree.add(sourceOf(e))
    } else if (Math.abs(Math.log(e.price / price)) > Math.log(OUTLIER_FACTOR)) {
      if (e.market.kind === 'dex' || pinned(e.market) || Math.abs(Math.log(e.price / price)) >= Math.log(SPLIT_FACTOR)) return
      out.add(e)
      outSources.add(sourceOf(e))
    }
  })
  return out.size && agree.size >= 2 && agree.size >= 2 * outSources.size && agreeing * 3 >= total * 2 ? out : null
}

/** Agreeing exchanges, counted once each. Keep their USD price through a temporary feed gap. */
function exchangeConsensus(entries) {
  let exchanges
  for (const e of entries) {
    if (e.market.kind !== 'cex' || !e.proven) continue
    exchanges ??= new Map()
    const prev = exchanges.get(e.market.exchange)
    if (!prev || e.market.at > prev.market.at) exchanges.set(e.market.exchange, e)
  }
  if (!exchanges || exchanges.size < 2) return null
  const quotes = [...exchanges.values()].sort((a, b) => a.price - b.price)
  if (quotes.at(-1).price > quotes[0].price * 1.03) return null
  return {
    priceText: medianPrice(quotes.map(e => ({ value: e.priceText, weight: 1 }))),
    at: Math.max(...quotes.map(e => Math.min(e.market.at, e.fxAt))),
  }
}

function heldExchangePrice(asset, { priceText, at }, now) {
  const price = Number(priceText), marketCap = totalCapCheck(asset, price * (capSupply(asset) ?? NaN), null)
  return {
    asset: asset.id, price, priceText, at, marketCap, fdv: asset.totalSupply == null ? null : price * asset.totalSupply,
    volume24h: null, trust: 'red', agents: 0, exchanges: 0,
    why: { agents: 0, provenAgents: 0, provenSources: 0, ownSources: 0, provenVolume24h: 0, exchanges: 0,
      pools: 0, independentSources: 0, spreadPct: null, ageMs: Math.max(0, now - at), fresh: false, stale: true,
      depegs: [], heldExchangePrice: true },
  }
}

// A balance read from a quiet pool can preserve an old price. Exchanges and pools with measured turnover
// give stronger evidence when prices are read at different times.
function tradingSourcesDisagree(used, core) {
  let low = Infinity, high = 0
  for (const e of used) {
    if (!core.has(e) || !e.proven) continue
    if (e.market.kind === 'dex' && (e.suspect || !(e.volume >= MARKET_POLICY.minPoolLiquidityUsd))) continue
    low = Math.min(low, e.price)
    high = Math.max(high, e.price)
  }
  return high > low * SOURCE_SPLIT_FACTOR
}

function summarize(asset, entries, now, { reference, addressReference, pinned, collisions, dayRatio, hasDepth,
  previousExchange, exchangePrices, knownContractSplit, setPath, recordContract, excludedPools, final }) {
  if (!entries.length && !previousExchange) return null
  const current = entries.filter(e => now - e.market.at <= 3 * e.market.window && !e.fxStale)
  if (!knownContractSplit && !current.some(e => e.exchangeFresh && e.proven)) {
    const hold = previousExchange ?? exchangeConsensus(entries)
    if (hold) {
      exchangePrices?.set(asset.id, hold)
      return heldExchangePrice(asset, hold, now)
    }
  }
  if (!entries.length) return null
  const timely = current.length ? current : entries
  // A path through a quote asset whose own sources disagree by more than 3% (often a ticker collision on some
  // venue) adds no reliable information; use it only when nothing better exists.
  const reliable = timely.filter((e) => e.fxSpread <= 0.03 + 1e-12)
  let used = reliable.length ? reliable : timely
  const active = e => e.market.kind !== 'dex' || e.volume > 0 || hasDepth(e.market)
  if (current.length && used.length > 1 && used.some(e => e.proven && active(e))) {
    used = used.filter(e => {
      if (active(e)) return true
      if (final) (excludedPools ??= {})[e.market.id] = 'no volume or usable depth'
      return false
    })
  }
  const contractAsset = asset.address !== 'native' && !asset.id.endsWith(':native')
  const wideVenueCount = asset.rank > 0 && asset.rank <= 50 ? 5 : 20
  const wideCoverage = contractAsset && reference > 0 && used.length >= wideVenueCount &&
    new Set(used.filter(e => e.market.kind === 'cex' && e.proven).map(e => e.market.exchange)).size >= wideVenueCount
  const poolReference = wideCoverage ? (addressReference?.fresh ? addressReference.price : null) : reference
  const contract = contractAsset && current.length ?
    splitContractMarkets(used, { now, reference: poolReference, addressReference, allEntries: entries, wideCoverage,
      hasDepth, liquidVolume: MARKET_POLICY.minPoolLiquidityUsd }) : null
  // The same ticker can be another project on some venues (collisions.js): keep one price cluster.
  // A native coin's pools trade its wrapped token; they never outvote its exchanges (inverted wSOL pools once
  // detached all 39 SOL exchange markets).
  const split = contract || splitCollisions(used, { reference: wideCoverage ? null : reference, pinned, dexAnchor: contractAsset,
    poolAnchor: e => !e.suspect && (e.volume >= MARKET_POLICY.minPoolLiquidityUsd || hasDepth(e.market)) })
  if (split) used = used.filter((e) => !split.excluded.has(e))
  const fallback = used.length === 0 ? contract?.addressReference : null
  const weigh = () => {
    const totalVolume = used.reduce((sum, e) => sum + (e.suspect ? 0 : e.volume), 0)
    // An implausible venue volume (volume-guard.js) weighs no more than the largest counted one.
    const counted = used.reduce((max, e) => (e.suspect ? max : Math.max(max, e.volume || 0)), 0)
    const weightOf = e => (e.suspect && counted > 0 ? Math.min(e.volume, counted) : e.volume)
    // A provisional venue (or an unverified quote currency) cannot buy control of the
    // USD median with invented turnover. Keep zero-volume supported prices as anchors.
    const supportedVolume = used.some(e => e.proven && e.volume > 0)
    const weights = used.map(e => ({ value: e.priceText, proven: e.proven,
      weight: (e.proven && !supportedVolume) || !totalVolume ? 1 : weightOf(e) }))
    const capped = capUnproven(capVenues(used, weights))
    return { totalVolume, capped, priceText: medianPrice(capped, SOURCE_SPLIT_FACTOR) }
  }
  let { totalVolume, capped, priceText } = fallback
    ? { totalVolume: null, capped: [], priceText: String(fallback.price) }
    : weigh()
  const dropped = Number(priceText) > 0 ? outliers(used, capped, Number(priceText), pinned) : null
  if (dropped) {
    used = used.filter((e) => !dropped.has(e))
    ;({ totalVolume, capped, priceText } = weigh())
  }
  const price = Number(priceText)
  if (!(price > 0) || !Number.isFinite(price)) return null
  const record = split && describeSplit(split, new Set(current), price)
  if (record) collisions?.set(asset.id, record)
  const core = coreEntries(used, capped)
  // A thin market's own reporter or quote-path spread (its last trade jumps between two reads) does not decide the 1%
  // or 3% line for the whole asset (Gate ETH/USD1 kept ETH yellow, owner node 11-20).
  const coreTotal = used.reduce((sum, e, i) => (core.has(e) ? sum + capped[i].weight : sum), 0)
  const coreQuotes = []
  const agents = new Set(),
    provenAgents = new Set(),
    provenSources = new Set(),
    ownSources = new Set(),
    exchanges = new Set(),
    pools = new Set(),
    sources = new Set()
  let alignedSpread = 0,
    quoteDisagreement = false,
    low = Infinity,
    high = 0,
    provenLow = Infinity,
    provenHigh = 0,
    coreWeight = 0,
    freshWeight = 0,
    coreCount = 0,
    freshCount = 0,
    at = fallback?.at ?? 0,
    oldest = fallback?.at ?? now
  for (const [i, entry] of used.entries()) {
    const { market, price: usd, fxAt, fxStale, fxFresh, proven, fxSpread } = entry
    for (const key of market.agents) agents.add(key)
    if (market.kind === 'dex') pools.add(market.id)
    else exchanges.add(market.exchange)
    const source = market.kind === 'dex' ? market.id : market.exchange
    sources.add(source)
    // Trust is judged on the core markets; thin outlying tails are counted above but do not decide it.
    if (!core.has(entry)) continue
    const entryFresh = !(now - market.at > market.window || fxStale || fxFresh === false)
    // Only fresh evidence confirms a price.
    if (proven && entryFresh) {
      provenSources.add(source)
      for (const key of market.provenAgents) provenAgents.add(key)
      if (market.ownFresh) ownSources.add(source)
    }
    if (!(coreTotal > 0) || capped[i].weight >= MATERIAL_SHARE * coreTotal) {
      alignedSpread = Math.max(alignedSpread, market.alignedSpread ?? market.spread, fxSpread)
      quoteDisagreement ||= !!(entry.rate.why.sourceDisagreement || entry.rate.why.quoteDisagreement)
    }
    low = Math.min(low, usd)
    high = Math.max(high, usd)
    if (proven) [provenLow, provenHigh] = [Math.min(provenLow, usd), Math.max(provenHigh, usd)]
    const timestamp = Math.min(market.at, fxAt)
    for (const quote of coreQuotes) {
      if (Math.abs(timestamp - quote.at) <= ALIGN_MS) {
        alignedSpread = Math.max(alignedSpread, Math.abs(usd - quote.price) / price)
      }
    }
    coreQuotes.push({ at: timestamp, price: usd })
    oldest = Math.min(oldest, timestamp)
    at = Math.max(at, timestamp)
    coreWeight += capped[i].weight
    coreCount++
    if (entryFresh) {
      freshWeight += capped[i].weight
      freshCount++
    }
  }
  // Fresh when fresh core markets carry at least half the core weight. Requiring every core market to be fresh
  // let one slowly polled venue (Bitstamp USDT/USD) mark USDT, and through it every USDT-quoted market, as old.
  const fresh = fallback ? fallback.fresh : coreWeight > 0 ? freshWeight * 2 >= coreWeight : freshCount * 2 >= coreCount
  // A core market more than SPLIT_FACTOR from the price after the split (pools or bundle-pinned markets of another
  // project, two equally supported projects) means there is no usable USD price: publish none rather than a red
  // guess. Judged on own/proven markets when there are any, so unproven keys cannot withhold a supported price.
  const [guardLow, guardHigh] = provenHigh > 0 ? [provenLow, provenHigh] : [low, high]
  const factor = Math.max(guardHigh / price, price / guardLow)
  if (factor > SPLIT_FACTOR + 1e-9) {
    collisions?.set(asset.id, { ...record, guard: { low: guardLow, high: guardHigh, price, ratio: factor } })
    return null
  }
  const depegs = [...new Set([...core].flatMap((e) => e.depegs))].sort()
  // The venues' own 24 h move (last / open) over the core markets, weighted like the price; checks change24h.
  const days = dayRatio ? used.flatMap((e, i) => {
    const ratio = core.has(e) && e.proven && !e.fxStale && !e.depegs.length && now - e.market.at <= 3 * e.market.window ?
      dayRatio(e.market) : null
    return ratio > 0 ? [{ value: ratio, weight: capped[i].weight }] : []
  }) : []
  const stale = current.length === 0
  // Green counts only own/proven identities across independently supported venues: five of them, or the node's
  // own fresh reads of two independent venues (peers cannot move a price the node measured itself, so a solo node
  // or a small network can still verify a price). Unproven reports remain visible and disagreement can still lower
  // trust.
  const confirmed = (provenAgents.size >= 5 && provenSources.size >= 2) || ownSources.size >= 2
  const wideSplit = guardHigh > guardLow * SOURCE_SPLIT_FACTOR
  const contractSplit = !!(contract?.material || knownContractSplit)
  const trust =
    stale || alignedSpread > 0.03 + 1e-12 || (wideSplit && tradingSourcesDisagree(used, core))
      ? 'red'
      : confirmed && !wideSplit && !contractSplit && !quoteDisagreement && alignedSpread <= 0.01 + 1e-12 && !depegs.length
        ? 'green'
        : 'yellow'
  // A cap is shown only for a price the node can stand behind: green, or yellow with two independent sources, the
  // token's own pool, or a native coin or stablecoin. One CEX ticker matched by symbol (Bitget RLB at $71 for Rollbit,
  // $109B) otherwise ranked a token third. The price and its caveat stay visible; a stale asset keeps its last cap.
  const capVisible = stale || trust === 'green' ||
    (trust === 'yellow' && (sources.size >= 2 || pools.size > 0 || asset.address === 'native' || !!asset.stable))
  let disagreement
  if (contract?.material) {
    const outside = [...contract.excluded].filter(e => e.proven && e.market.kind === 'cex')
      .map(e => ({ value: e.price, weight: 1 }))
    const otherPrice = weightedMedian(outside)
    if (otherPrice > 0) disagreement = { disagreementSpreadPct: Math.abs(otherPrice - price) / price * 100 }
  } else if (knownContractSplit) {
    disagreement = recordedDisagreement(knownContractSplit)
  }
  const why = {
    agents: agents.size,
    provenAgents: provenAgents.size,
    provenSources: provenSources.size,
    ownSources: ownSources.size,
    provenVolume24h: used.reduce((sum, e) => sum + (e.proven && !e.suspect ? e.volume : 0), 0),
    // Flagged proven turnover (volume-guard.js): not a total or a rank, but evidence that the market trades.
    ...(used.some(e => e.suspect) && {
      suspectVolume24h: used.reduce((sum, e) => sum + (e.proven && e.suspect ? e.volume : 0), 0) }),
    exchanges: exchanges.size,
    pools: pools.size,
    independentSources: sources.size,
    spreadPct: fallback ? null : Math.max(alignedSpread, (high - low) / price) * 100,
    alignedSpreadPct: alignedSpread * 100,
    ageMs: Math.max(0, now - oldest),
    fresh,
    stale,
    depegs,
    ...(wideSplit || contractSplit ? { sourceDisagreement: true } : {}),
    ...(wideSplit && { unresolvedSourceSplit: true }),
    ...(quoteDisagreement && { quoteDisagreement: true }),
    ...disagreement,
    ...(fallback && { referenceProviders: fallback.providers }),
    ...((contract || dropped) && { outliers: [...(contract?.excluded ?? []), ...(dropped ?? [])].map(e => e.market.id) }),
    ...(excludedPools && { excludedPools }),
  }
  const result = {
    asset: asset.id,
    price,
    priceText,
    at,
    volume24h: totalVolume,
    trust,
    why,
    agents: agents.size,
    exchanges: exchanges.size,
    // Without a circulating figure the cap uses the total supply until one is measured or reported.
    marketCap: !capVisible ? null : totalCapCheck(asset, price * (capSupply(asset) ?? NaN), totalVolume),
    fdv: asset.totalSupply == null || !capVisible ? null : price * asset.totalSupply,
    dayRatio: days.length ? weightedMedian(days) : null,
  }
  const exchange = exchangePrices && !stale && !contractSplit && exchangeConsensus(used.filter(e => e.exchangeFresh))
  if (exchange) exchangePrices.set(asset.id, exchange)
  else if (exchangePrices && previousExchange && !contractSplit) exchangePrices.set(asset.id, previousExchange)
  if (!final) setPath(result, used, core, capped)
  if (contract) recordContract?.(result, contract)
  return result
}

function recordedDisagreement(ratios) {
  const ratio = weightedMedian(ratios)
  return ratio > 0 ? { disagreementSpreadPct: Math.abs(ratio - 1) * 100, disagreementRecorded: true } : null
}

// A chain deployment without a price of its own (BSC USDT, Base USDC: their pools price other tokens, nothing prices
// them) borrows a signed sibling's measured price as its USD rate, so a chain's DEX prices never rest on one third-party
// reference (11-20: a lapsed llama reference dropped every DEX price on Base, BSC, Optimism and Polygon). It is refused
// when the deployment's own evidence disagrees with the sibling by more than this bound. 2% sits above a healthy peg read
// through a volatile pair (pool fee ≤ 1% plus up to a minute of drift between the pool and the venue reads) and below the
// 3% at which sources turn red, so a borrowed rate never hides a disagreement the trust rule would show.
export const BORROW_BOUND = 0.02
const TRUST_ORDER = { green: 0, yellow: 1, red: 2 }

/** The weighted median USD price the deployment's own fresh, supported pools imply against counter assets whose price
 * does not rest on it; null without such evidence. */
function ownEvidence(id, { byBase, byQuote, rates, paths, now, hasDepth }, referenceAgrees) {
  const implied = []
  for (const [list, side] of [[byBase.get(id), 'base'], [byQuote.get(id), 'quote']]) {
    for (const m of list ?? []) {
      if (!m.provenAgents.length || now - m.at > 3 * m.window || !(m.price > 0)) continue
      const counter = side === 'base' ? m.quote : m.base
      const rate = counter === id ? null : rates.get(counter)
      if (!rate || rate.trust === 'red' || rate.why.unresolvedSourceSplit || rate.why.stale || rate.why.fresh === false ||
          paths.get(rate)?.has(id) || rate.why.borrowedFrom ||
          !(counter === 'fiat:USD' || rate.why.provenSources > 0 || rate.why.referenceProviders?.length)) continue
      if (rate.why.referenceProviders?.every(p => p === 'dexscreener')) continue
      const value = side === 'base' ? m.price * rate.price : rate.price / m.price
      if (!(value > 0) || !Number.isFinite(value)) continue
      const usd = m.usdVolume ?? (m.baseVolume > 0 ? m.baseVolume * (side === 'base' ? value : rate.price) : 0)
      if (m.kind === 'dex') {
        // Quiet pools can be out of date even when their balances were just read. When the measured sibling
        // and the address reference agree, only pools with measured trading can outweigh both prices.
        if (referenceAgrees ? usd < MARKET_POLICY.minPoolLiquidityUsd : !(usd > 0 || hasDepth(m))) continue
      }
      implied.push({ value, usd })
    }
  }
  if (!implied.length) return null
  const total = implied.reduce((sum, e) => sum + e.usd, 0)
  return weightedMedian(implied.map(e => ({ value: e.value, weight: total > 0 ? e.usd : 1 })))
}

/** A deployment's USD rate taken from its sibling: the sibling's price, time and trust; no volume of its own. */
function borrowedRate(token, id, lender) {
  const price = lender.price
  return {
    asset: id,
    price,
    priceText: lender.priceText ?? String(price),
    at: lender.at,
    volume24h: null,
    marketCap: totalCapCheck(token, price * (capSupply(token) ?? NaN), null),
    fdv: token?.totalSupply == null ? null : token.totalSupply * price,
    agents: 0,
    exchanges: 0,
    trust: lender.trust,
    why: {
      agents: 0,
      provenAgents: lender.why.provenAgents,
      provenSources: lender.why.provenSources,
      ownSources: 0,
      provenVolume24h: 0,
      exchanges: 0,
      pools: 0,
      independentSources: 0,
      spreadPct: lender.why.spreadPct,
      alignedSpreadPct: lender.why.alignedSpreadPct,
      ageMs: lender.why.ageMs,
      fresh: lender.why.fresh,
      stale: false,
      depegs: lender.why.depegs,
      borrowedFrom: lender.asset,
    },
  }
}

/**
 * Borrow decisions against the rates resolved without borrowing: a deployment that quotes a market and has no fresh
 * price of its own (none, stale or only a reference) takes its best measured sibling (green before yellow before red,
 * then more proven sources, volume, id; never a reference-only or stale one), unless its own pools or its reference
 * disagree by more than BORROW_BOUND. A refused deployment keeps the existing rules (its reference, when it has one).
 */
function borrowRates(lenders, assets, context) {
  const { rates, byQuote, references } = context
  const out = new Map()
  for (const [id, siblings] of lenders) {
    if (!byQuote.has(id)) continue
    const own = rates.get(id)
    if (own && !own.why.stale && (own.why.sourceDisagreement || !own.why.referenceProviders?.length)) continue
    let lender = null
    for (const sibling of siblings) {
      const p = rates.get(sibling)
      if (!p || p.why.stale || p.why.unresolvedSourceSplit || p.why.referenceProviders?.length || p.why.borrowedFrom ||
          !(p.why.pools + p.why.exchanges > 0) || !(p.price > 0)) continue
      const order = !lender ? -1 : (TRUST_ORDER[p.trust] ?? 3) - (TRUST_ORDER[lender.trust] ?? 3) ||
        lender.why.provenSources - p.why.provenSources || (lender.volume24h ?? 0) - (p.volume24h ?? 0) ||
        (p.asset < lender.asset ? -1 : 1)
      if (order < 0) lender = p
    }
    if (!lender) continue
    const off = value => value > 0 && Math.abs(value / lender.price - 1) > BORROW_BOUND + 1e-12
    const ref = references.get(id)
    if (off(ref?.price)) continue
    const referenceAgrees = ref && context.now - ref.at <= CONTRACT_REFERENCE_FRESH_MS &&
      ref.why.referenceProviders?.some(isAddressProvider)
    if (off(ownEvidence(id, context, referenceAgrees))) continue
    out.set(id, borrowedRate(assets.get(id), id, lender))
  }
  return out
}

/**
 * Use a USD-anchored conversion graph. Each path visits an asset at most once.
 * options.pinned(market) identifies bundle symbolMap markets for the wide price-cluster check. options.collisions receives each
 * asset's split and guard diagnostics from the final pass; options.referencePrices (asset → USD) anchors splits
 * (default: the fresh references); options.lenders (deployment → signed sibling ids, `priceSiblings`) lets a quote
 * without a price of its own borrow its sibling's (borrowRates).
 */
export function aggregateAssets(...args) {
  const steps = aggregateAssetsSteps(...args)
  for (;;) {
    const { done, value } = steps.next()
    if (done) return value
  }
}

/** aggregateAssets as a generator that yields every AGGREGATE_STEP assets, so a background rebuild can let requests
 * run in between. Callers that cannot pause use aggregateAssets. */
const AGGREGATE_STEP = 100
export function* aggregateAssetsSteps(assets, markets, now, references = new Map(),
  { pinned = () => false, collisions, referencePrices, contractReferences, dayRatio, lenders, suspects, hasDepth = () => false,
    previousExchanges, exchangePrices, knownContractSplits } = {}) {
  const byBase = new Map(), byQuote = new Map(), quoteAssets = new Set(), poolBases = new Set(), poolsByQuote = new Map()
  const borrowingAssets = new Set()
  let counted = 0
  for (const m of markets) {
    if (++counted % AGGREGATE_STEP === 0) yield
    if (!byBase.has(m.base)) byBase.set(m.base, [])
    byBase.get(m.base).push(m)
    if (m.quote !== 'fiat:USD') quoteAssets.add(m.quote)
    if (m.kind === 'dex') {
      poolBases.add(m.base)
      if (m.quote !== 'fiat:USD') {
        if (!poolsByQuote.has(m.quote)) poolsByQuote.set(m.quote, [])
        poolsByQuote.get(m.quote).push(m)
      }
    }
    if (lenders?.has(m.quote)) {
      if (!byQuote.has(m.quote)) {
        byQuote.set(m.quote, [])
        for (const sibling of lenders.get(m.quote)) borrowingAssets.add(sibling)
      }
      byQuote.get(m.quote).push(m)
      borrowingAssets.add(m.base)
    }
  }
  const resolved = new Map(references)
  for (const [id, ratios] of knownContractSplits ?? []) {
    const reference = references.get(id)
    if (reference) resolved.set(id, { ...reference, why: {
      ...reference.why, sourceDisagreement: true, ...recordedDisagreement(ratios),
    } })
  }
  const fiat = { price: 1, at: Infinity, why: { stale: false, depegs: [] } }
  // Resolve direct fiat markets first, then quote assets in successive rounds. Freeze each
  // round's conversion rates to avoid circular valuation and insertion-order dependence.
  let frontier = new Map([['fiat:USD', fiat]])
  const rates = new Map([...resolved, ...frontier])
  const paths = new WeakMap()
  const setPath = (result, used, core, weights) => {
    if (!quoteAssets.has(result.asset) && !borrowingAssets.has(result.asset)) return
    const path = new Set([result.asset])
    for (const [i, entry] of used.entries()) {
      if (!core.has(entry) || !(weights[i].weight > 0)) continue
      const { market, rate } = entry
      path.add(market.quote)
      if (market.kind === 'dex') path.add(market.id)
      for (const id of paths.get(rate) ?? []) path.add(id)
    }
    paths.set(result, path)
  }
  const blockedQuotes = new Map()
  const evaluate = (asset, { final = false, circularPools, recordContract } = {}) => {
    const entries = []
    let excludedPools
    for (const market of byBase.get(asset.id) ?? []) {
      const rate = rates.get(market.quote), path = rate && paths.get(rate)
      if (!rate) continue
      // Pool-derived references without their quote path and older address references are display prices only.
      const providers = rate.why.referenceProviders
      if (providers?.length && (rate.why.fresh === false || providers.every(p => p === 'dexscreener'))) continue
      if (final && market.kind === 'cex' && blockedQuotes.get(market.quote)?.has(venueQuoteLabel(market))) continue
      const circular = market.quote === asset.id || path?.has(asset.id)
      if (market.kind === 'dex') {
        if (circular || path?.has(market.id) || circularPools?.has(market.id)) {
          if (final) (excludedPools ??= {})[market.id] = 'circular quote'
          continue
        }
      } else if (circular) continue
      const priceText = multiplyPrice(market.priceText ?? market.price, rate.priceText ?? rate.price)
      const price = Number(priceText)
      if (!(price > 0) || !Number.isFinite(price)) continue
      const depegs = [...rate.why.depegs]
      if (assets.get(market.quote)?.stable && Math.abs(rate.price - 1) > 0.01) depegs.push(market.quote)
      // The USD price of a different asset still depends on resolving this price gap.
      const wideDisagreement = rate.why.unresolvedSourceSplit || (rate.trust === 'red' && rate.why.sourceDisagreement)
      const fxSpread = wideDisagreement ? rate.why.spreadPct : rate.why.alignedSpreadPct ?? rate.why.spreadPct
      entries.push({
        market,
        rate,
        price,
        priceText,
        // The market's own USD price (market price × quote rate), never the asset's aggregate price.
        volume: market.usdVolume ?? market.baseVolume * price,
        // volume-guard.js: the reported volume stays out of the asset's 24 h volume and caps its median weight.
        suspect: suspects?.has(market.id) === true,
        fxAt: rate.at,
        fxStale: rate.why.stale,
        fxFresh: rate.why.fresh,
        fxSpread: (fxSpread ?? 0) / 100,
        exchangeFresh: market.kind === 'cex' && now - market.at <= market.window &&
          !rate.why.stale && rate.why.fresh !== false,
        proven: market.provenAgents.length > 0 &&
          (rate === fiat || rate.why.provenSources > 0 || rate.why.referenceProviders?.length > 0),
        depegs,
      })
    }
    const knownContractSplit = knownContractSplits?.get(asset.id)
    const result = summarize(asset, entries, now, {
      reference: referencePrices?.get(asset.id) ?? references.get(asset.id)?.price, pinned, hasDepth, setPath,
      addressReference: contractReferences?.get(asset.id),
      previousExchange: previousExchanges?.get(asset.id), knownContractSplit,
      collisions: final ? collisions : null, dayRatio: final ? dayRatio : null,
      exchangePrices: final ? exchangePrices : null,
      recordContract, excludedPools, final,
    })
    return result?.why.stale && knownContractSplit && references.has(asset.id) ? null : result
  }
  const rounds = function* (first) {
    for (let depth = 0; depth < 4 && frontier.size; depth++) {
      frontier = new Map()
      for (const id of byBase.keys()) {
        if (++counted % AGGREGATE_STEP === 0) yield
        if (rates.has(id) && !(first && depth === 0 && references.has(id))) continue
        const asset = assets.get(id)
        const result = asset && evaluate(asset)
        if (result) frontier.set(id, result)
      }
      for (const [id, value] of frontier) {
        rates.set(id, value)
        if (++counted % AGGREGATE_STEP === 0) yield
      }
    }
  }
  yield* rounds(true)
  // Borrowing is decided on the rates resolved without it, then the assets it makes reachable resolve in more rounds.
  const borrowed = lenders?.size ? borrowRates(lenders, assets, { byBase, byQuote, rates, paths, references, now, hasDepth })
    : new Map()
  if (borrowed.size) {
    for (const [id, rate] of borrowed) {
      paths.set(rate, new Set([id, rate.why.borrowedFrom, ...(paths.get(rates.get(rate.why.borrowedFrom)) ?? [])]))
      rates.set(id, rate)
      resolved.set(id, rate)
    }
    frontier = new Map(borrowed)
    yield* rounds(false)
  }
  // A directly priced quote can acquire most of its weight from pools in the full book. Test the complete
  // quote paths as well as the frozen conversion paths before allowing a pool to price either side.
  const quotePaths = new Map(), corrected = new Map()
  const recordContract = (result, split) => {
    blockedQuotes.set(result.asset, new Set([...split.detached].map(e => venueLabel(e.market).key)))
    if (quoteAssets.has(result.asset) && result.trust !== 'red') corrected.set(result.asset, result)
  }
  for (const [id, rate] of borrowed) {
    if (++counted % AGGREGATE_STEP === 0) yield
    if (!quoteAssets.has(id)) continue
    quotePaths.set(id, paths.get(rate))
    quoteAssets.add(rate.why.borrowedFrom)
  }
  for (const id of contractReferences?.keys() ?? []) {
    if (quoteAssets.has(id) && byBase.has(id)) poolBases.add(id)
  }
  for (const id of poolBases) {
    if (++counted % AGGREGATE_STEP === 0) yield
    if (borrowed.has(id) || !quoteAssets.has(id)) continue
    const asset = assets.get(id)
    const result = asset && evaluate(asset, { recordContract })
    const path = result && paths.get(result)
    if (path && quoteAssets.has(id)) quotePaths.set(id, path)
  }
  for (const [id, result] of corrected) rates.set(id, result)
  const circularPools = new Set()
  for (const [quote, pools] of poolsByQuote) {
    if (++counted % AGGREGATE_STEP === 0) yield
    if (!quotePaths.has(quote)) continue
    const remaining = [quote], dependencies = new Set(remaining)
    for (const id of remaining) {
      if (++counted % AGGREGATE_STEP === 0) yield
      for (const dependency of quotePaths.get(id)) {
        if (dependencies.has(dependency)) continue
        dependencies.add(dependency)
        if (quotePaths.has(dependency)) remaining.push(dependency)
      }
    }
    for (const pool of pools) {
      if (++counted % AGGREGATE_STEP === 0) yield
      if (dependencies.has(pool.base) || dependencies.has(pool.id)) circularPools.add(pool.id)
    }
  }
  for (const id of byBase.keys()) {
    if (++counted % AGGREGATE_STEP === 0) yield
    // A borrowed deployment had no price of its own; any it gains now rests on a borrowed rate, so it stays borrowed.
    if (borrowed.has(id)) continue
    const asset = assets.get(id)
    const result = asset && evaluate(asset, { final: true, circularPools })
    if (result) resolved.set(id, result)
  }
  for (const [id, price] of previousExchanges ?? []) {
    if (++counted % AGGREGATE_STEP === 0) yield
    const asset = assets.get(id)
    if (asset && !knownContractSplits?.has(id) && !byBase.has(id)) {
      exchangePrices?.set(id, price)
      resolved.set(id, heldExchangePrice(asset, price, now))
    }
  }
  return resolved
}
