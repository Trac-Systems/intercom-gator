import { finishSteps, sortSlices, writeSlices } from '../../../store/src/work-slices.js'
import { assetAddress, moveChain, moveQuoteRank, objectId, validToken as validMoveToken } from '../sources/move/identity.js'
import { tronHex } from '../sources/tron/address.js'
import { QUOTES, WTRX } from '../sources/tron/deployments.js'
import { familyToken } from '../sources/family-tokens.js'
import { readCatalogAliases } from '../sources/cex-symbols.js'
import { categoryLabels } from '@gator/bundle'
import { nativeCategoryId } from './native-category.js'
import { symbolPattern } from '../obs/index.js'
import { CONTRACT_REFERENCE_REASON, isContractSplit, quoteRate, SPLIT_FACTOR, SPLIT_REVIEW_MS,
  venueLabel } from '../aggregate/collisions.js'

const EVM = /^0x[0-9a-f]{40}$/i
const SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const POOL_ID = /^0x[0-9a-f]{64}$/
// Wrapped SOL is native SOL one to one; Solana pools quote SOL by this mint.
const WRAPPED_SOL = 'So11111111111111111111111111111111111111112'
// Durable ticker-collision splits live in settings rows: engine-split/<venue>/<label>.
const SPLIT = 'engine-split/'
/**
 * The bundle adapter merges derived defaults (natives, linked multi-chain tokens, stablecoins) into every venue's
 * symbolMap. A venue's own (curated) entries are those that differ from the value most venues share for that label;
 * only they are bundle statements about that venue's ticker and win over a price-cluster split.
 * @returns {Map<string, Set<string>>} venue id → curated labels
 */
export function curatedSymbols(exchanges) {
  const values = new Map()
  for (const e of exchanges)
    for (const [label, id] of Object.entries(e.symbolMap ?? {})) {
      if (!values.has(label)) values.set(label, new Map())
      values.get(label).set(id, (values.get(label).get(id) ?? 0) + 1)
    }
  const curated = new Map()
  for (const e of exchanges)
    for (const [label, id] of Object.entries(e.symbolMap ?? {})) {
      const [shared, count] = [...values.get(label)].sort((a, b) => b[1] - a[1])[0]
      if (id === shared && count > exchanges.length / 2) continue
      if (!curated.has(e.id)) curated.set(e.id, new Set())
      curated.get(e.id).add(label)
    }
  return curated
}
export function assetId(chain, address) {
  return chain + ':' + (EVM.test(address) ? address.toLowerCase() : address)
}

/** The market map, also indexed by exchange and by base, in the map's own order, so a venue's or an asset's jobs do not
 * scan every market (owner node 11-21: one scan of all markets took 1-1.2 s, for every venue job on scheduler turns,
 * and froze the daemon). Markets are replaced through set(), never edited in place. */
const MARKET_INDEX_FIELDS = ['exchange', 'base']

export class MarketMap extends Map {
  #by = { exchange: new Map(), base: new Map() }
  #seq = new Map()
  #next = 0
  #unordered = new Set()
  #lazyBases
  constructor({ lazyBases = false } = {}) {
    super()
    this.#lazyBases = lazyBases
  }
  #add(field, market, id, appended) {
    const key = market[field]
    if (key == null || (field === 'base' && this.#lazyBases && !key.startsWith('unresolved:'))) return
    const index = this.#by[field]
    const ids = index.get(key)
    if (ids === undefined) { index.set(key, id); return }
    if (!appended) this.#unordered.add(field + '\0' + key)
    if (typeof ids === 'string') index.set(key, new Set([ids, id]))
    else ids.add(id)
  }
  #remove(field, market, id) {
    const index = this.#by[field], key = market[field]
    const ids = index.get(key)
    if (ids === undefined) return
    if (typeof ids === 'string') {
      index.delete(key)
      return
    }
    ids.delete(id)
    if (ids.size === 1) {
      index.set(key, ids.values().next().value)
      this.#unordered.delete(field + '\0' + key)
    }
  }
  set(id, market) {
    const old = super.get(id)
    const appended = old === undefined
    if (appended) this.#seq.set(id, this.#next++)
    super.set(id, market)
    for (const field of MARKET_INDEX_FIELDS) {
      if (old && old[field] === market[field]) continue
      if (old) this.#remove(field, old, id)
      this.#add(field, market, id, appended)
    }
    return this
  }
  delete(id) {
    const old = super.get(id)
    if (old) for (const field of MARKET_INDEX_FIELDS) this.#remove(field, old, id)
    this.#seq.delete(id)
    return super.delete(id)
  }
  clear() {
    super.clear()
    this.#by.exchange.clear()
    this.#by.base.clear()
    this.#seq.clear()
    this.#unordered.clear()
  }
  /** The markets whose `field` ('exchange' or 'base') equals key, in map order. */
  *where(field, key) {
    if (field === 'base' && this.#lazyBases && typeof key === 'string' && !key.startsWith('unresolved:')) {
      // Only the optional per-asset source jobs need resolved bases. Collision
      // review uses unresolved bases, whose index is maintained from startup.
      this.#lazyBases = false
      for (const [id, market] of this) {
        if (!market.base?.startsWith('unresolved:')) this.#add(field, market, id, true)
      }
    }
    const ids = this.#by[field].get(key)
    if (ids === undefined) return
    if (typeof ids === 'string') { yield super.get(ids); return }
    const tag = field + '\0' + key
    if (this.#unordered.has(tag)) {
      // A market moved here from another key: restore map order once.
      const sorted = [...ids].sort((a, b) => this.#seq.get(a) - this.#seq.get(b))
      ids.clear()
      for (const id of sorted) ids.add(id)
      this.#unordered.delete(tag)
    }
    for (const id of ids) yield super.get(id)
  }
}

/** Resolve symbols only inside a venue. An ambiguous label cannot create a price relationship. */
const SLICED_RESTORE = Symbol()

export class Registry {
  constructor(store, catalog, categorySources, mode) {
    if (mode !== SLICED_RESTORE) finishSteps(this.load(store, catalog, categorySources))
  }
  static *restore(store, catalog, categorySources) {
    const registry = new Registry(store, catalog, categorySources, SLICED_RESTORE)
    yield* registry.load(store, catalog, categorySources)
    return registry
  }
  *load(store, catalog, categorySources = []) {
    this.store = store
    this.catalog = catalog
    this.assets = new Map()
    this.markets = new MarketMap({ lazyBases: true })
    /** Called with a market id whose engine_latest rows were deleted (the book keeps those rows in memory). */
    this.latestCleared = new Set()
    this.symbols = new Map()
    this.seedIds = new Set(catalog.assets.map((a) => a.id))
    this.fixedRanks = new Map(catalog.assets.filter((a) => a.rank > 0).map((a) => [a.id, a.rank]))
    this.main = new Map()
    this.active = new Map()
    this.pinned = new Set()
    this.venues = new Map(catalog.exchanges.map((e) => [e.id, e]))
    this.curated = curatedSymbols(catalog.exchanges)
    this.chains = new Map(catalog.chains.map((c) => [c.id, c]))
    // RPC-less networks enter the signed catalog specifically for their native CEX identity.
    this.nativeSymbols = new Map(catalog.assets.filter(a => a.address === 'native' &&
      this.chains.get(a.chain)?.family === 'cex-only').map(a => [a.symbol.toUpperCase(), a.id]))
    this.db = store.writer
    this.wireMarkets = store.deferred?.group('wire market identities', market => this.saveMarket(market))
    this.writeAsset = this.db.prepare(`INSERT INTO engine_asset_data VALUES (?,?,?,?,?)
      ON CONFLICT(asset) DO UPDATE SET decimals=coalesce(excluded.decimals,decimals),
      supply=coalesce(excluded.supply,supply), totalSupply=coalesce(excluded.totalSupply,totalSupply), stable=excluded.stable
      WHERE (decimals,supply,totalSupply,stable) IS NOT (coalesce(excluded.decimals,decimals),
        coalesce(excluded.supply,supply),coalesce(excluded.totalSupply,totalSupply),excluded.stable)`)
    this.writeMarket = this.db.prepare(`INSERT INTO engine_market_data(market,symbol,inverse) VALUES (?,?,?)
      ON CONFLICT(market) DO UPDATE SET symbol=coalesce(excluded.symbol,symbol), inverse=excluded.inverse
      WHERE (symbol,inverse) IS NOT (coalesce(excluded.symbol,symbol),excluded.inverse)`)
    this.marketSymbols = store.deferred?.group('venue market symbols', market =>
      this.writeMarket.run(market.id, market.symbol, market.inverse ? 1 : 0))
    this.verifyPool = this.db.prepare(`UPDATE pools SET token0=:token0,token1=:token1,dex=:dex,kind=:kind,block=:block,tx=:tx
      WHERE chain=:chain AND pool=:pool AND (token0,token1,dex,kind,block,tx) IS NOT (:token0,:token1,:dex,:kind,:block,:tx)`)
    this.discoveryCategories = new Map(categorySources.flatMap(s =>
      (s.assetCategories ?? []).filter(a => this.chains.has(a.id.split(':', 1)[0]))
        .map(a => [a.id, categoryLabels[a.category]])))
    const hasCategoryIds = catalog.assets.some(t => Object.hasOwn(categoryLabels, t.category))
    this.store.transaction(() => {
      // A classification can annotate a discovered asset but cannot register it as a CEX currency.
      const previous = store.getSetting('engine-discovery-categories') ?? []
      if (previous.length || this.discoveryCategories.size) {
        const revise = this.db.prepare("UPDATE assets SET category=? WHERE id=? AND kind='token' AND category IS NOT ?")
        const withdraw = this.db.prepare("UPDATE assets SET category=NULL WHERE id=? AND kind='token' AND category=?")
        for (const [id, label] of previous) {
          if (!this.discoveryCategories.has(id) && !this.seedIds.has(id)) withdraw.run(id, label)
        }
        for (const [id, label] of this.discoveryCategories) revise.run(label, id, label)
        store.setSetting('engine-discovery-categories', [...this.discoveryCategories])
      }
      for (const token of catalog.assets) {
        const legacy = hasCategoryIds ? null : token.category
        const category = Object.hasOwn(categoryLabels, token.category) ? categoryLabels[token.category]
          : legacy ?? categoryLabels[nativeCategoryId(token.id)] ?? (!hasCategoryIds && token.stable ? 'Stablecoin' : null)
        this.saveAsset({ ...token, category })
      }
    })
    this.marketOrigin = this.db.prepare('UPDATE engine_market_data SET fromHint=? WHERE market=? AND fromHint<>?')
    const savedAssets = this.db.prepare(`SELECT a.id,a.chain,a.address,a.symbol,a.name,a.category,a.rank,a.views,
      a.kind,d.decimals,d.supply,d.totalSupply,d.stable FROM assets a LEFT JOIN engine_asset_data d ON d.asset=a.id`)
    // Older supported Node releases return dictionaries. The array read avoids creating one for every saved row.
    savedAssets.setReturnArrays?.(true)
    let n = 0
    for (const row of savedAssets.iterate()) {
      const [id, chain, address, symbol, name, category, rank, views, kind, decimals, supply, totalSupply, stable] =
        Array.isArray(row) ? row : Object.values(row)
      this.indexAsset({ id, chain, address, symbol, name, category, rank: store.effectiveAssetRank(id, rank),
        views, kind, decimals, supply, totalSupply, stable })
      if (++n % 128 === 0) yield
    }
    const catalogueAliases = readCatalogAliases(this.db)
    const savedMarkets = this.db.prepare(`SELECT m.id,m.kind,m.exchange,m.chain,m.base,m.quote,m.instrument,m.volume24h,
      m.funding,m.openInterest,m.oiChange24h,d.symbol,d.inverse,d.fromHint
      FROM markets m LEFT JOIN engine_market_data d ON d.market=m.id ORDER BY m.id`)
    savedMarkets.setReturnArrays?.(true)
    const rebind = []
    for (const row of savedMarkets.iterate()) {
      const [id, kind, exchange, chain, base, quote, instrument, volume24h, funding, openInterest, oiChange24h,
        symbol, inverse, fromHint] = Array.isArray(row) ? row : Object.values(row)
      const alias = catalogueAliases.get(id)
      const market = { id, kind, exchange, chain, base: this.assets.get(base)?.id ?? base,
        quote: this.assets.get(quote)?.id ?? quote, instrument, volume24h, funding, openInterest, oiChange24h,
        symbol: alias ? symbol ?? alias : symbol, inverse: alias ? inverse ?? 0 : inverse, fromHint: alias ? fromHint ?? 0 : fromHint }
      this.markets.set(id, market)
      if (kind === 'cex' && this.nativeSymbols.size && this.venues.has(exchange)) rebind.push(market)
      if (++n % 128 === 0) yield
    }
    /** venue:label → { venue, label, asset, price, keptPrice, ratio, at, checkedAt } (see aggregate/collisions.js) */
    this.splits = new Map()
    for (const row of this.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'engine-split/%'").all()) {
      try {
        const split = JSON.parse(row.value)
        if (typeof split?.venue === 'string' && typeof split.label === 'string' && typeof split.asset === 'string')
          this.splits.set(split.venue + ':' + split.label, split)
      } catch {}
    }
    // Restore durable pairs against newly signed identities before replaying their observations.
    // The venue and traded pair are unchanged, so their own price history still belongs to this market.
    yield* writeSlices(rebind, store.transaction, market => {
      const venue = this.venues.get(market.exchange), pair = market.id.split(':')[2]?.split('-')
      if (pair?.length !== 2 || !pair.some(s => this.nativeSymbols.has(s))) return
      const [base, quote] = pair.map((s, i) => this.nativeSymbols.has(s) ? this.resolve(venue, s) :
        i === 0 ? market.base : market.quote)
      if (!base || !quote || (base === market.base && quote === market.quote)) return
      this.db.prepare('DELETE FROM asset_markets WHERE asset=? AND market=?').run(market.base, market.id)
      const updated = { ...market, base, quote }
      this.store.upsertMarket(updated)
      if (this.assets.has(base)) this.store.linkAssetMarket(base, market.id)
      this.markets.set(market.id, updated)
    })
  }

  saveAsset(asset) {
    this.store.upsertAsset(asset)
    this.writeAsset.run(
      asset.id,
      asset.decimals ?? null,
      asset.supply ?? null,
      asset.totalSupply ?? null,
      asset.stable ? 1 : 0
    )
  }
  indexAsset(asset) {
    this.assets.set(asset.id, asset)
    // An arbitrary newly discovered token cannot claim a CEX currency code.
    if (!this.seedIds.has(asset.id)) return
    const sym = asset.symbol.toUpperCase()
    if (!this.symbols.has(sym)) this.symbols.set(sym, new Set())
    this.symbols.get(sym).add(asset.id)
  }
  token(chain, address, info = {}) {
    if ((moveChain(chain) && assetAddress(chain, address) === 'native') || (address === WRAPPED_SOL && this.chains.get(chain)?.family === 'solana') ||
        (address === WTRX && this.chains.get(chain)?.family === 'tron')) {
      const native = this.assets.get(assetId(chain, 'native'))
      if (native) return native
    }
    return this.registerToken(chain, address, info)
  }
  // A purchase commits to the exact mint, including wrapped SOL. Market routes can still resolve it to native SOL.
  registerToken(chain, address, info = {}) {
    const id = assetId(chain, address)
    const prev = this.assets.get(id)
    if (prev && (prev.decimals != null || info.decimals == null)) return prev
    const label =
      typeof info.symbol === 'string' && /^[^\p{Cc}<>]{1,32}$/u.test(info.symbol) ? info.symbol : address
    const name = typeof info.name === 'string' && /^[^\p{Cc}<>]{1,100}$/u.test(info.name) ? info.name : label
    const decimals =
      Number.isInteger(info.decimals) && info.decimals >= 0 && info.decimals <= 77 ? info.decimals : null
    const token = { symbol: label, name, ...prev, id, chain, address, decimals: decimals ?? prev?.decimals ?? null }
    if (this.discoveryCategories.has(id)) token.category = this.discoveryCategories.get(id)
    if (this.store.inTransaction?.()) this.saveAsset(token)
    else this.store.transaction(() => this.saveAsset(token))
    this.indexAsset(token)
    this.store.onRollback?.(() => prev ? this.assets.set(id, prev) : this.assets.delete(id))
    return token
  }
  canBindContract(venue, label, fallback) {
    if (!fallback || fallback.startsWith('fiat:') || this.curated.get(venue.id)?.has(label)) return false
    return fallback.startsWith('unresolved:') || (!venue.symbolMap?.[label] && !fallback.endsWith(':native'))
  }
  resolve(venue, label, reviewing = false) {
    const fallback = this.resolveDefault(venue, label, reviewing)
    if (!venue.contracts?.bindings.has(label) || !this.canBindContract(venue, label, fallback)) return fallback
    const id = venue.contracts.bindings.get(label), split = this.splits.get(venue.id + ':' + label)
    if (id && (reviewing || split?.asset !== id || split.reviewing)) return id
    return 'unresolved:' + venue.id + ':' + label
  }
  resolveDefault(venue, label, reviewing = false) {
    if (
      [
        'USD',
        'EUR',
        'GBP',
        'JPY',
        'KRW',
        'CHF',
        'AUD',
        'CAD',
        'BRL',
        'TRY',
        'IDR',
        'PHP',
        'THB',
        'MXN',
        'ZAR',
        'PLN',
        'SGD',
        'NZD',
      ].includes(label)
    )
      return 'fiat:' + label
    const split = this.splits.get(venue.id + ':' + label)
    if (!reviewing && isContractSplit(split?.reason) && !split.reviewing) return 'unresolved:' + venue.id + ':' + label
    const explicit = venue.symbolMap?.[label]
    if (explicit && this.curated.get(venue.id)?.has(label)) return this.assets.has(explicit) ? explicit : null
    // A label split off as another project on this venue stays unresolved until the daily re-check.
    const native = this.nativeSymbols.get(label)
    if (!reviewing && split && !split.reviewing && (!native || split.asset === native)) return 'unresolved:' + venue.id + ':' + label
    if (native) return native
    if (explicit) return this.assets.has(explicit) ? explicit : null
    const ids = this.symbols.get(label)
    return ids?.size === 1 ? [...ids][0] : 'unresolved:' + venue.id + ':' + label
  }
  register(market, coalesceSymbol = false, initialAlias) {
    const old = this.markets.get(market.id)
    if (old?.base === market.base && old.quote === market.quote) {
      if (!market.symbol || old.symbol === market.symbol) return old
      // A source alias can change independently of the registered asset pair.
      // The registry supplies the live alias, and SQLite only needs the final
      // alias for restart. New markets and pair rebindings stay atomic.
      if (coalesceSymbol && this.marketSymbols && old.kind === 'cex' && old.exchange === market.exchange &&
          !this.wireMarkets.get(market.id)) {
        this.marketSymbols.set(market.id, market)
        this.markets.set(market.id, market)
        this.store.onRollback(() => this.markets.set(market.id, old))
        return market
      }
    }
    const save = () => {
      const rebinding = old && (old.base !== market.base || old.quote !== market.quote)
      if (rebinding) {
        this.db.prepare('DELETE FROM asset_markets WHERE asset=? AND market=?').run(old.base, market.id)
        this.db.prepare('DELETE FROM engine_latest WHERE market=?').run(market.id)
      }
      this.saveMarket(market, old ? undefined : initialAlias)
      this.marketSymbols?.delete(market.id)
      this.wireMarkets?.delete(market.id)
      if (rebinding) for (const cleared of this.latestCleared) cleared(market.id)
    }
    if (this.store.inTransaction?.()) save()
    else this.store.transaction(save)
    this.markets.set(market.id, market)
    this.store.onRollback?.(() => old ? this.markets.set(market.id, old) : this.markets.delete(market.id))
    return market
  }
  saveMarket(market, initialAlias) {
    this.store.upsertMarket(market)
    if (this.assets.has(market.base)) this.store.linkAssetMarket(market.base, market.id)
    if (!initialAlias?.(market.id, market.symbol)) {
      this.writeMarket.run(market.id, market.symbol ?? null, market.inverse ? 1 : 0)
    }
  }
  cexMarket(venueId, baseLabel, quoteLabel, symbol) {
    const venue = this.venues.get(venueId)
    if (
      !venue ||
      venue.derivativeOnly ||
      !symbolPattern.test(baseLabel) ||
      !symbolPattern.test(quoteLabel) ||
      baseLabel === quoteLabel
    )
      return null
    let base = this.resolve(venue, baseLabel), quote = this.resolve(venue, quoteLabel)
    // Two labels that the venue trades against one another cannot both denote the same contract.
    if (base && base === quote) {
      if (venue.contracts?.bindings.get(baseLabel) === base) base = 'unresolved:' + venueId + ':' + baseLabel
      if (venue.contracts?.bindings.get(quoteLabel) === quote) quote = 'unresolved:' + venueId + ':' + quoteLabel
    }
    if (!base || !quote || base === quote || base === 'fiat:USD') return null
    return {
      id: 'cex:' + venueId + ':' + baseLabel + '-' + quoteLabel,
      kind: 'cex',
      exchange: venueId,
      base,
      quote,
      symbol,
    }
  }
  cex(venueId, baseLabel, quoteLabel, symbol, initialAlias) {
    const market = this.cexMarket(venueId, baseLabel, quoteLabel, symbol)
    return market && this.register(market, true, initialAlias)
  }
  /** A CEX market whose venue label the bundle maps explicitly for that venue. */
  mapped(market) {
    const label = venueLabel(market)
    return !!(label && this.curated.get(label.venue)?.has(label.label))
  }
  /** Reclassify a venue's label after a price split, including quotes when the contract itself is in dispute. */
  *splitMarkets(key, asset, preview, contract = false) {
    const [venue, label] = key.split(':')
    const managesQuote = contract || this.venues.get(venue)?.contracts?.bindings.has(label)
    for (const registered of this.markets.where('exchange', venue)) {
      if (registered.kind !== 'cex') continue
      const market = preview?.get(registered.id) ?? registered
      const [baseLabel, quoteLabel] = market.id.split(':')[2].split('-')
      const base = baseLabel === label ? asset : market.base
      const quote = managesQuote && quoteLabel === label ? asset : market.quote
      if (market.base !== base || market.quote !== quote) yield { ...market, base, quote }
    }
  }
  rebindLabel(key, asset, contract) {
    const changed = []
    for (const next of this.splitMarkets(key, asset, null, contract)) {
      const market = this.markets.get(next.id)
      const { base, quote } = next
      if (this.wireMarkets?.get(market.id)) {
        this.wireMarkets.set(market.id, next)
        this.markets.set(market.id, next)
        this.store.onRollback(() => this.markets.set(market.id, market))
        changed.push(market.id)
        continue
      }
      if (market.base !== base) this.db.prepare('DELETE FROM asset_markets WHERE asset=? AND market=?').run(market.base, market.id)
      this.store.rebindMarketPair(market.id, base, quote)
      if (market.base !== base && this.assets.has(base)) this.store.linkAssetMarket(base, market.id)
      this.markets.set(market.id, next)
      this.store.onRollback?.(() => this.markets.set(market.id, market))
      changed.push(market.id)
    }
    return changed
  }
  /**
   * Reference prices read for each asset's address in the last day (median per asset). They anchor collision splits;
   * the 10-minute freshness the USD price needs would let the choice depend on where the reference rotation is.
   */
  referencePrices(now) {
    const prices = new Map()
    this.referenceQuery ??= this.db.prepare('SELECT asset,price FROM engine_references WHERE at>=? AND price>0')
    for (const r of this.referenceQuery.iterate(now - SPLIT_REVIEW_MS))
      prices.set(r.asset, [...(prices.get(r.asset) ?? []), r.price])
    return new Map([...prices].map(([asset, list]) => {
      const sorted = list.sort((a, b) => a - b)
      return [asset, sorted[(sorted.length - 1) >> 1] / 2 + sorted[sorted.length >> 1] / 2]
    }))
  }
  /**
   * Preview splits checked a day ago or more against their original asset for one aggregation.
   * A split is reviewed early (at most every 10 minutes) when the asset's reference price sits near the detached price
   * and far from the kept one (a turnover or venue-count choice that the token's own price contradicts).
   */
  reviewSplits(now, references = new Map(), snapshots, prices, contractReferences) {
    const far = (a, b) => !(Math.abs(Math.log(a / b)) <= Math.log(SPLIT_FACTOR))
    const contradicted = s => {
      const ref = references.get(s.asset)
      return now - s.checkedAt >= 600_000 && ref > 0 && s.price > 0 && s.keptPrice > 0 &&
        !far(s.price, ref) && far(s.keptPrice, ref)
    }
    const due = new Map()
    for (const [key, split] of this.splits) {
      if (now - split.checkedAt < SPLIT_REVIEW_MS && !contradicted(split)) continue
      if (isContractSplit(split.reason)) {
        const kept = snapshots?.get(split.asset)
        const ref = split.reason === CONTRACT_REFERENCE_REASON ? contractReferences?.get(split.asset) : null
        const price = kept?.why.pools && kept.why.fresh && kept.trust !== 'red' ? kept.price : ref?.fresh ? ref.price : null
        if (!(price > 0)) continue
        let agrees = false
        for (const m of this.markets.where('base', 'unresolved:' + key)) {
          const p = prices?.get(m.id)
          if (!p?.provenAgents.length || now - p.at > p.window) continue
          const rate = quoteRate(snapshots, p.quote)
          if (rate && Math.abs(p.price * rate / price - 1) <= 0.03) agrees = true
        }
        if (!agrees) continue
      }
      due.set(key, this.resolve(this.venues.get(split.venue) ?? { id: split.venue }, split.label, true))
    }
    return due
  }
  /**
   * Persist the detachments of one aggregation (collisions from aggregateAssets) and rebind those markets to
   * `unresolved:<venue>:<label>`. Only fresh markets with own/proven evidence, against a supported kept cluster, are
   * detached durably. Reviewed splits that were not seen again are dropped (their markets stay with the asset).
   * `prices` (the book's market prices) get the new base so this refresh's ranking already ignores them.
   */
  /** Whether applySplits would change anything: a split under review, or a supported asset with a proven, current
   * detached group. The book classifies before the last slice when it would not. */
  splitsPending(collisions, review = new Map()) {
    if (review.size) return true
    for (const record of collisions.values()) {
      if (record.kept?.supported && (record.detached ?? []).some(d => d.proven && d.current)) return true
    }
    return false
  }
  durableSplits(collisions) {
    const durable = []
    for (const [asset, record] of collisions) {
      if (!record.kept?.supported) continue
      const groups = new Map()
      for (const d of record.detached ?? [])
        if (d.proven && d.current) groups.set(d.key, [...(groups.get(d.key) ?? []), d])
      for (const [key, items] of groups) durable.push({ asset, record, key, items })
    }
    return durable
  }
  *previewSplitPrices(durable, prices, reviewed) {
    for (const { key, record } of durable) {
      for (const market of this.splitMarkets(key, 'unresolved:' + key, reviewed, isContractSplit(record.kept.reason))) {
        reviewed.set(market.id, market)
        const p = prices.get(market.id)
        if (p) { p.base = market.base; p.quote = market.quote }
        yield
      }
      yield
    }
  }
  applySplits(collisions, prices, now, review = new Map(), durable = this.durableSplits(collisions)) {
    const confirmed = new Set()
    if (!durable.length && !review.size) return confirmed
    this.store.transaction(() => {
      for (const [key, base] of review) {
        if (base) this.rebindLabel(key, base, isContractSplit(this.splits.get(key)?.reason))
      }
      for (const { asset, record, key, items } of durable) {
        const values = items.map(d => d.price).sort((a, b) => a - b)
        const price = values[(values.length - 1) >> 1] / 2 + values[values.length >> 1] / 2
        const { venue, label } = items[0]
        const previous = this.splits.get(key)
        const split = { venue, label, asset, price, keptPrice: record.kept.price, reason: record.kept.reason,
          ratio: record.kept.price > 0 ? price / record.kept.price : null,
          at: previous?.asset === asset ? previous.at : now, checkedAt: now }
        this.store.setSetting(SPLIT + venue + '/' + label, split)
        this.splits.set(key, split)
        this.store.onRollback(() => previous ? this.splits.set(key, previous) : this.splits.delete(key))
        confirmed.add(key)
        for (const id of this.rebindLabel(key, 'unresolved:' + key, isContractSplit(split.reason))) {
          const p = prices?.get(id)
          if (p) {
            const market = this.markets.get(id)
            p.base = market.base
            p.quote = market.quote
          }
        }
      }
      for (const key of review.keys()) {
        const split = this.splits.get(key)
        if (confirmed.has(key) || !split) continue
        this.db.prepare('DELETE FROM settings WHERE key=?').run(SPLIT + split.venue + '/' + split.label)
        this.splits.delete(key)
        this.store.onRollback(() => this.splits.set(key, split))
      }
    })
    return confirmed
  }
  known(id) {
    if (this.markets.has(id)) return this.markets.get(id)
    const market = this.knownCandidate(id)
    return market && this.register(market)
  }
  knownCandidate(id) {
    const [kind, venue, pair] = id.split(':')
    if (kind !== 'cex' || !pair) return null
    const [base, quote] = pair.split('-')
    const definition = this.venues.get(venue)
    if (
      !definition ||
      [base, quote].some((label) => {
        const id = this.resolve(definition, label)
        return !id || id.startsWith('unresolved:')
      })
    )
      return null
    return this.cexMarket(venue, base, quote)
  }
  acceptObservations(rows) {
    const pending = new Map()
    const admitted = rows.map(([id]) => {
      if (this.markets.has(id) || pending.has(id)) return true
      const market = this.knownCandidate(id)
      if (!market) return false
      if (!this.markets.has(market.id)) pending.set(market.id, market)
      return true
    })
    if (pending.size) {
      // Keep a failed transaction from publishing partial market identities into the map.
      this.store.transaction(() => {
        for (const market of pending.values()) {
          if (this.wireMarkets) this.wireMarkets.set(market.id, market)
          else this.saveMarket(market)
        }
      })
      for (const [id, market] of pending) {
        this.markets.set(id, market)
        this.store.onRollback?.(() => this.markets.delete(id))
      }
    }
    return admitted
  }
  persistAcceptedMarkets(rows) {
    if (!this.wireMarkets) return
    for (const { market } of rows) {
      const candidate = this.wireMarkets.get(market)
      if (!candidate) continue
      this.saveMarket(candidate)
      this.wireMarkets.delete(market)
    }
  }
  pool(discovery, info = {}, fromHint = false) {
    if (this.store.inTransaction?.()) return this.registerPool(discovery, info, fromHint)
    return this.store.transaction(() => this.registerPool(discovery, info, fromHint))
  }
  registerPool(discovery, info, fromHint) {
    const { chain, pool, token0, token1, dex } = discovery
    const definition = this.chains.get(chain)
    if (!definition || token0 === token1) return null
    const isSol = definition.family === 'solana'
    const isTron = definition.family === 'tron'
    const isMove = moveChain(chain) && definition.family === chain
    const family = familyToken(definition.family)
    const validToken = address => {
      if (family) return family.valid(address)
      if (isMove) return validMoveToken(chain, address)
      if (isTron) return address === 'native' ? discovery.kind === 'v1' : !!tronHex(address)
      return isSol ? SOL.test(address) : EVM.test(address) || address === 'native'
    }
    if (
      !validToken(token0) ||
      !validToken(token1) ||
      !((isMove || family) ? objectId(pool) : isTron ? tronHex(pool) : isSol ? SOL.test(pool) : EVM.test(pool) || POOL_ID.test(pool))
    )
      return null
    const id = 'dex:' + chain + ':' + pool
    const first = this.token(chain, token0, info.token0),
      second = this.token(chain, token1, info.token1)
    if (first.id === second.id) return null
    // A secondary TRON quote can acquire its own USD route through USDT or native TRX.
    const score = t => {
      if (isMove) return moveQuoteRank(chain, t)
      if (t.stable || family?.stable.has(t.address)) return 3
      if (family) return t.address === 'native' ? 2 : 0
      if (isTron) return t.address === 'native' ? 2 : Number(QUOTES.includes(t.address))
      return definition.quotes.includes(t.address) ? 2 : 0
    }
    const inverse = score(first) > score(second) || (score(first) === score(second) && first.id > second.id)
    const base = inverse ? second.id : first.id,
      quote = inverse ? first.id : second.id
    const existing = this.markets.get(id)
    if (existing && (existing.base !== base || existing.quote !== quote)) return null
    this.store.upsertPool(discovery)
    // A discovery hint may precede local verification. Persist the verified identity in the shared row.
    if (!existing) this.verifyPool.run({ token0, token1, dex, kind: discovery.kind,
      block: discovery.block ?? null, tx: discovery.tx ?? null, chain, pool })
    const market = this.register({ id, base, quote, chain, exchange: dex, kind: 'dex', inverse })
    // Preserve public-only enrichment across restart until an independent scan sees this pool.
    const origin = Number(fromHint && (!existing || existing.fromHint === 1))
    if (Number(market.fromHint ?? 0) !== origin) {
      this.marketOrigin.run(origin, id, origin)
      market.fromHint = origin
    }
    return market
  }
  *rankPlan(snapshots, prices, now, suspects, staleRanks) {
    const ranked = [], supported = new Set(), updates = new Map()
    let n = 0
    for (const p of snapshots.values()) {
      if (p.why.provenSources || p.why.referenceProviders?.length) {
        ranked.push(p)
        supported.add(p.asset)
      }
      if (++n % 256 === 0) yield
    }
    const ordered = yield* sortSlices(ranked, (a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0) ||
      (b.why.provenVolume24h ?? 0) - (a.why.provenVolume24h ?? 0) || a.asset.localeCompare(b.asset))
    const reserved = new Set(this.fixedRanks.values())
    for (const ids of [snapshots.keys(), staleRanks]) {
      for (const id of ids) {
        const asset = this.assets.get(id)
        if (asset?.rank != null && !this.fixedRanks.has(id) && !supported.has(id)) updates.set(id, null)
        if (++n % 256 === 0) yield
      }
    }
    let rank = 0
    for (const p of ordered) {
      const a = this.assets.get(p.asset)
      if (a && !this.fixedRanks.has(a.id)) {
        do { rank++ } while (reserved.has(rank))
        if (a.rank !== rank) updates.set(a.id, rank)
      }
      if (++n % 256 === 0) yield
    }
    const main = new Map(), active = new Map()
    for (const p of prices.values()) {
      if (++n % 256 === 0) yield
      // An unverified volume (including zero) cannot pick a main market or stop exploration.
      if (!p.provenAgents.length) continue
      const fx = snapshots.get(p.quote)
      const rate = p.quote === 'fiat:USD' ? 1 : fx?.why.provenSources || fx?.why.referenceProviders?.length ? fx.price : 0
      const reported = p.usdVolume ?? p.baseVolume * p.price * rate
      active.set(p.id, (reported > 0 || p.baseVolume > 0) && now - p.at <= 3600000)
      // An implausible venue volume never picks the main market.
      const volume = suspects.has(p.id) ? 0 : reported
      const best = main.get(p.base)
      if (!best || volume > best.volume || (volume === best.volume && p.id < best.id))
        main.set(p.base, { id: p.id, volume })
    }
    return { updates, main, active }
  }
  rankMarkets(snapshots, prices, now, suspects = new Map(), staleRanks = [], prepared, staged = false) {
    const { updates, main, active } = prepared ?? finishSteps(this.rankPlan(snapshots, prices, now, suspects, staleRanks))
    const pinned = new Set(this.db.prepare('SELECT asset FROM watchlist UNION SELECT asset FROM portfolio')
      .all().map(row => row.asset))
    this.store.transaction(() => {
      for (const [id, rank] of updates) {
        const asset = this.assets.get(id)
        if (!asset) continue
        const previous = asset.rank
        if (!staged) this.store.setAssetRank(id, rank)
        asset.rank = rank
        this.store.onRollback(() => { asset.rank = previous })
      }
      const previous = { main: this.main, active: this.active, pinned: this.pinned }
      Object.assign(this, { pinned, main, active })
      this.store.onRollback(() => Object.assign(this, previous))
    })
  }
  marketRank(market) {
    const rank = this.assets.get(market.base)?.rank
    const main = this.main.get(market.base)
    return main && rank > 0 && rank <= 50 && main.id !== market.id ? 51 : rank
  }
  setSupply(id, { circulatingSupply, totalSupply, upperBound }) {
    const a = this.assets.get(id)
    if (!a) throw new RangeError('Unknown asset')
    for (const n of [circulatingSupply, totalSupply])
      if (n != null && (!Number.isFinite(n) || n < 0)) throw new RangeError('Invalid supply')
    if (circulatingSupply != null) {
      a.supply = circulatingSupply
      // Total minus burn addresses is only an upper bound on circulation (not persisted; supply.js restores it).
      if (upperBound) a.supplyUpperBound = true
      else delete a.supplyUpperBound
    }
    if (totalSupply != null) a.totalSupply = totalSupply
    this.saveAsset(a)
  }
  /** Jobs of the markets on one exchange (the index; same result and order as jobsFor(m => m.exchange === id)). */
  jobsForExchange(id) { return this.jobsFor(() => true, this.markets.where('exchange', id)) }
  /** Jobs of the markets of one base asset (same result and order as jobsFor(m => m.base === id)). */
  jobsForBase(id) { return this.jobsFor(() => true, this.markets.where('base', id)) }
  jobsFor(predicate, from = this.markets.values()) {
    const markets = []
    for (const market of from)
      if (predicate(market)) {
        const rank = this.marketRank(market)
        const relevance = this.pinned.has(market.base) ? 6 : undefined
        markets.push({
          id: market.id,
          rank,
          relevance,
          active: (rank > 0 && rank <= 500) || this.active.get(market.id) !== false,
        })
      }
    return markets
  }
}
