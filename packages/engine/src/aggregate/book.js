import { MARKET_POLICY } from '../../../store/src/markets.js'
import { finishSteps, sortSlices, writeSlices } from '../../../store/src/work-slices.js'
import { pruneByKey } from '../../../store/src/prune-slices.js'
import { multiplyPrice } from './decimal.js'
import { aggregateAssetsSteps, capSupply, marketMedian, totalCapCheck, weightedMedian } from './index.js'
import { decimal } from '../obs/index.js'
import { coverageTarget, COVERAGE_WINDOWS } from '../scheduler/index.js'
import { zeroTickerBook, marketHalts } from '../sources/cex.js'
import { confirmContractSplits, CONTRACT_REFERENCE_FRESH_MS, CONTRACT_REFERENCE_MAX_AGE_MS, isAddressProvider, isContractSplit,
  marketUsdVolume, quoteRate } from './collisions.js'
import { volumeSuspects } from './volume-guard.js'
import { evidenceComparisons } from './evidence-comparisons.js'
import { PersistedBookPrices } from './persisted-prices.js'
import { poolAdmissionCache } from './pool-depths.js'

/** Largest spread between an asset's references that still makes one anchor (stablecoins: their 1% de-peg rule x2). */
export const REFERENCE_AGREEMENT = Object.freeze({ stable: 0.02, other: 0.1 })

const DAY = 86400_000
const NO_HISTORICAL_CLOSES = [null, null, null]
// change24h from the node's hourly history must agree with the venues' own 24 h move within this factor. History
// written while another listing set the price (INDEX at $0.0046 before Coinbase's $0.209; CTX at HTX's $0.54) would
// otherwise rank the asset first among gainers or losers.
const DAY_CHECK_FACTOR = 1.25
const DAY_TICK_MS = 2 * 3600_000
// History further than this from the venues' move for ten minutes was written under another listing: the asset's
// bars are dropped (at most once a day) so its chart and change7d lose the cliff; the seeder refills them from the
// current venues. The daily cap bounds a venue whose open is not a rolling 24 h one.
const HISTORY_BREAK_FACTOR = 1.4
const FLAT_DAY_FACTOR = 1.02
const FLAT_DAY_CHECK_FACTOR = 1.05
const FLAT_HISTORY_BREAK_FACTOR = 1.10
const HISTORY_BREAK_MS = 600_000
const HISTORY_RESET_GAP_MS = DAY
export const PROVEN = 3
const COVERAGE_TTL_MS = 15_000
// A strike is one disagreement > 3% with a contemporaneous local read. A data mute needs a pattern: within the last
// hour at least MUTE_STRIKES disagreements that are at least MUTE_SHARE of the peer's checks. Lifetime strikes muted every
// honest peer of a 39k-market node within a day (volatile pairs) and cut the node off the network (11-20, v0.1.9).
// A peer row more than MAGNITUDE times away from the market's recent price is held back: one peer read a Base FLUX pool
// at 1e10 times its price (11-28) and lifted FLUX above Bitcoin for minutes, because the 3% spot check needs a local read
// within 30 s, which a quiet pool rarely has. The reference is this node's own read within the hour (then no number of
// peers can outvote it), else the other reporters' recent median. A real move still gets through: without a recent own
// read, a level that a second, different reporter confirms within MAGNITUDE_CONFIRM of each other inside
// MAGNITUDE_PENDING_MS is accepted. Held rows never cost a strike (honest peers in a real 10x move must not be punished).
const MAGNITUDE = 10
const MAGNITUDE_REFERENCE_MS = 3_600_000
const MAGNITUDE_CONFIRM = 2
const MAGNITUDE_PENDING_MS = 600_000
const STRIKE_WINDOW_MS = 3_600_000
const MUTE_STRIKES = 5
const MUTE_SHARE = 0.5
const CHECK_LOG_CAP = 4096
// The in-memory latest rows are compared with engine_latest this often (a count and two modular sums, ~0.1 s on 179k
// rows); any drift (a rolled-back write, a writer the mirror does not know) reloads them from the table.
const LATEST_CHECK_MS = 60_000
const SUM_MOD = 1_000_003
// With reuse enabled (maxStaleMs > 0) a rebuild is reused for at least this many times its own duration, so rebuilds
// take at most ~1/(1+REBUILD_SPACING) of the main thread however large the book grows.
const REBUILD_SPACING = 4
// With reuse enabled a read never waits for a rebuild: it returns the last one and leaves the new one to the background,
// in slices of about SLICE_MS between which requests run (owner node 11-20: a 0.8-1 s rebuild every few seconds made a
// click wait up to 1.3 s). Once the last rebuild is older than this, the next background rebuild starts at once and runs
// in larger slices (STALE_SLICE_MS) so it finishes sooner. Reads used to rebuild synchronously here instead: on a node
// whose sliced rebuilds take longer than this, every such read froze the daemon for 8-10 s (owner node 11-21: hourly
// routine calls failed with "Daemon unavailable").
const READ_LIMIT_MS = 15_000
const SLICE_MS = 25
const STALE_SLICE_MS = 50
const POOL_DEPTH_PAGE = 512
// A background rebuild waits at most this long for its spacing, so a long first (cold) rebuild cannot push the next one
// past READ_LIMIT_MS (bench 11-20: 15.6 s -> one read rebuilt at once, 578 ms).
// Change-figure candle lookups are reused this long (same bucket) instead of re-read on every rebuild.
export const HISTORY_TTL_MS = 60_000
// The 24h/7d figures read hourly candles that closed a day or a week ago; they only move when the hour changes.
export const HOURLY_HISTORY_TTL_MS = 10 * 60_000
const SPACING_CAP_MS = 10_000
// Large nodes (owner node 12-03: 273k priced assets, one rebuild 9-12 s CPU / 17-35 s wall) capped at 10 s spacing kept a
// rebuild running a third of the time and every rebuild restarted the sliced market lists, so a tab could wait a minute
// or never load. Once one rebuild costs LARGE_REBUILD_MS of CPU, prices may be up to LARGE_READ_LIMIT_MS old (owner
// 12-03: "yes" to ~60 s on large nodes) and the spacing cap rises to LARGE_SPACING_CAP_MS (4 x rebuild, ~20% share).
export const LARGE_REBUILD_MS = 3_000
export const LARGE_READ_LIMIT_MS = 60_000
const LARGE_SPACING_CAP_MS = 45_000
const retaining = new WeakSet()

function retainComparisons(store) {
  if (retaining.has(store)) return
  retaining.add(store)
  // New receipts can match local evidence within 30s of the raw retention floor. The
  // last displayed check and all of its candidate peer prices retain the old 24h lifetime.
  store.onPrune(function* (db, { now }) {
    yield* pruneByKey(db, 'engine_latest', ['market', 'reporter'], 'srcTs<?', now - DAY)
    yield* pruneByKey(db, 'engine_last_spot', ['market'], 'srcTs<?', now - DAY)
    const cutoff = now - 2 * 3_600_000 - 30_000
    yield* pruneByKey(db, 'engine_spot_checks', ['localId', 'reporter'], `c.srcTs<? AND NOT EXISTS (
      SELECT 1 FROM obs o JOIN engine_last_spot h ON h.market=o.market
      WHERE o.id=c.localId AND h.localId=c.localId AND h.reporter=c.reporter)`, cutoff)
    yield* pruneByKey(db, 'engine_checks', ['obsId'], `EXISTS (
      SELECT 1 FROM obs o LEFT JOIN engine_last_spot h ON h.market=o.market AND h.reporter=o.reporter
        AND h.srcTs BETWEEN o.srcTs-30000 AND coalesce(o.lastTs,o.srcTs)+30000
      WHERE o.id=c.obsId AND coalesce(o.lastTs,o.srcTs)<? AND h.localId IS NULL)`, cutoff)
  })
}
const deviation = (price, local) => Math.abs(Number(price) / Number(local) - 1)

/** Charge accepted rows by local arrival. Each active key owns at least one of the global slots. */
class UnprovenIngest {
  batches = []
  keys = new Map()
  used = 0
  dropSeconds = new Array(3600)

  admit(key, requested, now) {
    let expired = 0
    for (const batch of this.batches) {
      if (batch.at > now - MARKET_POLICY.ingestWindow) break
      this.used -= batch.count
      const remaining = this.keys.get(batch.key) - batch.count
      if (remaining) this.keys.set(batch.key, remaining)
      else this.keys.delete(batch.key)
      expired++
    }
    if (expired) this.batches.splice(0, expired)
    const used = this.keys.get(key) ?? 0
    const count = Math.min(requested, MARKET_POLICY.unprovenPerKey - used, MARKET_POLICY.unprovenTotal - this.used)
    if (count) {
      this.keys.delete(key)
      this.keys.set(key, used + count)
      this.batches.push({ at: now, key, count })
      this.used += count
    }
    if (count < requested) {
      const second = Math.floor(now / 1000), slot = second % this.dropSeconds.length
      if (this.dropSeconds[slot]?.second !== second) this.dropSeconds[slot] = { second, count: 0 }
      this.dropSeconds[slot].count += requested - count
    }
    return count
  }

  dropped1h(now) {
    const cutoff = Math.floor(now / 1000) - this.dropSeconds.length
    return this.dropSeconds.reduce((sum, bucket) => sum + (bucket.second > cutoff ? bucket.count : 0), 0)
  }
}

export class MarketBook {
  constructor({ store, registry, ownKey, clock, followed, siblings = new Map(), onPrice = () => {}, onDisagreement = () => {} }) {
    // siblings (`priceSiblings`): a quote deployment without a price of its own borrows a signed sibling's as its USD rate.
    Object.assign(this, { store, registry, ownKey, clock, siblings, onPrice, onDisagreement })
    this.snapshots = new Map()
    /** @type {Map<string, import('./volume-guard.js').Suspect>} market → why its reported volume is not counted */
    this.volumeSuspects = new Map()
    this.marketPrices = new Map()
    this.halted = marketHalts(registry)
    this.dirty = true
    this.refreshed = -Infinity
    this.maxStaleMs = 0
    this.rebuildMs = 0
    this.unprovenIngest = new UnprovenIngest()
    store.trackMarketActivity(clock, store.onPrune)
    retainComparisons(store)
    if (store.evidence) {
      this.evidence = store.evidence
      this.evidence.comparisons ??= evidenceComparisons(store)
    }
    const db = store.writer
    const hasFollows = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='follows'").get()
    const follows = hasFollows && db.prepare('SELECT 1 FROM follows WHERE key=?')
    this.followed = followed ?? (key => !!(follows && follows.get(key)))
    this.covered = new Map()
    this.updateLatest = db.prepare(`INSERT INTO engine_latest(market, reporter, srcTs, obsId)
      VALUES (?,?,?,?)
      ON CONFLICT(market,reporter) DO UPDATE SET srcTs=excluded.srcTs,obsId=excluded.obsId
      WHERE excluded.srcTs > engine_latest.srcTs`)
    // Most receipts extend a span in place. Its reverse index only needs a write
    // when the latest pointer changes to a different observation.
    this.advanceLatest = db.prepare(`UPDATE engine_latest SET srcTs=?
      WHERE market=? AND reporter=? AND obsId=? AND srcTs<?`)
    // engine_latest joined to its observations, kept in memory as market → reporter → row. Re-reading all of it on every
    // rebuild was ~60% of a 1.1-1.7 s rebuild at 179k rows (owner node 11-20) and blocked every request meanwhile.
    // Every writer mirrors into it: ingest (after its transaction commits), the 24 h prune, a re-mapped market.
    this.latest = null
    this.magnitudePending = new Map()
    this.latestChecked = -Infinity
    this.latestReloads = 0
    this.latestAll = db.prepare(`SELECT l.market,l.reporter,l.srcTs,l.obsId,o.price,o.bid,o.ask,o.baseVol24h,o.quoteVol24hUsd
      ${this.evidence ? ',o.ordinal,coalesce(o.seq,o.id) AS seq' : ''}
      FROM engine_latest l JOIN obs o ON o.id=l.obsId ORDER BY l.obsId`)
    this.latestSums = db.prepare(`SELECT count(*) AS n,coalesce(sum(srcTs % ${SUM_MOD}),0) AS ts,
      coalesce(sum(obsId % ${SUM_MOD}),0) AS ids FROM engine_latest`)
    store.onPrune((_db, { now }) => this.forgetLatest(now - DAY))
    registry.latestCleared?.add(market => {
      this.evidence?.clearLatest(market)
      const rows = this.latest?.get(market)
      if (rows) {
        this.latest.delete(market)
        if (this.evidence) store.onRollback(() => this.latest.set(market, rows))
      }
    })
    this.peers = db.prepare(`SELECT o.id,o.price,o.reporter,o.market,l.srcTs,o.ordinal,coalesce(o.seq,o.id) AS seq FROM engine_latest l JOIN obs o ON o.id=l.obsId
      WHERE l.market=? AND l.srcTs BETWEEN ? AND ? AND l.reporter<>?`)
    this.check = db.prepare(`INSERT INTO engine_checks VALUES (:id,mark_receipt(NULL,:ordinal))
      ON CONFLICT(obsId) DO UPDATE SET hits=mark_receipt(hits,:ordinal) WHERE NOT receipt_checked(hits,:ordinal)`)
    this.spot = db.prepare(`INSERT INTO engine_spot_checks(localId,reporter,hits,srcTs,price)
      VALUES (:localId,:reporter,mark_receipt(NULL,:ordinal),:srcTs,:price) ON CONFLICT(localId,reporter) DO UPDATE SET
      hits=mark_receipt(hits,:ordinal),price=CASE WHEN excluded.srcTs>srcTs THEN excluded.price ELSE price END,
      srcTs=max(srcTs,excluded.srcTs) WHERE NOT receipt_checked(hits,:ordinal)`)
    this.firstStrike = db.prepare(`UPDATE engine_spot_checks SET struck=mark_receipt(struck,:ordinal)
      WHERE localId=:localId AND reporter=:reporter AND NOT receipt_checked(struck,:ordinal)`)
    this.lastSpot = db.prepare(`INSERT INTO engine_last_spot VALUES (?,?,?,?,?) ON CONFLICT(market) DO UPDATE SET
      localId=excluded.localId,reporter=excluded.reporter,srcTs=excluded.srcTs,seq=excluded.seq
      WHERE (excluded.srcTs,excluded.seq)>(srcTs,seq)
        OR ((excluded.srcTs,excluded.seq)=(srcTs,seq) AND excluded.reporter<reporter)`)
    this.lastOwn = db.prepare(`SELECT o.price,l.srcTs FROM engine_latest l JOIN obs o ON o.id=l.obsId
      WHERE l.market=? AND l.reporter=?`)
    this.reputation = db.prepare('SELECT * FROM reporters WHERE key=?')
    this.standing = db.prepare('SELECT agreements FROM engine_standing WHERE reporter=?')
    this.agree = db.prepare(`INSERT INTO engine_standing VALUES (?,1,?,?) ON CONFLICT(reporter) DO UPDATE
      SET agreements=min(agreements+1,?),checkedAt=excluded.checkedAt,lastObs=excluded.lastObs
      WHERE excluded.checkedAt>=checkedAt+60000 AND excluded.lastObs<>lastObs`)
    this.resetStanding = db.prepare('UPDATE engine_standing SET agreements=0,checkedAt=? WHERE reporter=?')
    // Strikes after an expired mute start again at 1; :mute is the new mute's end or 0.
    this.recordStrike = db.prepare(`INSERT INTO reporters(key,strikes,mutedUntil) VALUES (:key,1,:mute)
      ON CONFLICT(key) DO UPDATE SET strikes=CASE WHEN mutedUntil>0 AND mutedUntil<=:now THEN 1 ELSE min(strikes+1,1000) END,
      mutedUntil=CASE WHEN :mute>0 THEN :mute WHEN mutedUntil<=:now THEN 0 ELSE mutedUntil END`)
    // An agreeing check takes one strike back.
    this.forgive = db.prepare('UPDATE reporters SET strikes=strikes-1 WHERE key=? AND strikes>0')
    // A single disagreement costs one step of standing; a mute resets it.
    this.loseStanding = db.prepare('UPDATE engine_standing SET agreements=max(agreements-1,0),checkedAt=? WHERE reporter=?')
    this.checkLog = new Map()
    this.historyBreaks = new Map()
    this.historyResets = new Map()
    this.exchangePrices = new Map()
    this.pendingContractSplits = new Map()
    this.history = store.candleClose
    this.historyCache = new Map()
    this.referenceRows = db.prepare('SELECT * FROM engine_references WHERE at>=? ORDER BY asset,provider')
    this.persistedPrices = new PersistedBookPrices(store)
    this.rebuilding = null
    this.rebuildTimer = null
    this.rebuildError = null
    this.stopped = false
    this.sliceMs = SLICE_MS
    this.firstPublication = Promise.withResolvers()
    this.poolDepths = db.prepare(`SELECT m.base,m.quote,p.liquidity FROM pools p
      JOIN markets m ON m.id='dex:'||p.chain||':'||p.pool WHERE p.liquidity IS NOT NULL`)
    this.pricingPoolDepth = db.prepare('SELECT liquidity FROM pools WHERE chain=? AND pool=?')
    // Filter by the assets being classified before probing the pool index.
    // A large restored database can hold far more pools than current USD prices.
    const separator = "instr(substr(m.id,5),':')"
    this.activePoolDepths = db.prepare(`WITH wanted AS MATERIALIZED (SELECT value FROM json_each(?))
      SELECT m.base,m.quote,p.liquidity FROM markets m CROSS JOIN pools p
      WHERE m.id GLOB 'dex:*:*' AND (m.base IN wanted OR m.quote IN wanted)
      AND p.chain=substr(m.id,5,${separator}-1) AND p.pool=substr(m.id,5+${separator})
      AND p.liquidity IS NOT NULL`)
    // Both side indexes end in rowid, so the join probes at most one page of pools per call.
    this.poolPages = ['base', 'quote'].map(side => db.prepare(`WITH page AS MATERIALIZED (
      SELECT id,rowid FROM markets INDEXED BY engine_${side}_markets WHERE ${side}=? AND rowid>?
      ORDER BY rowid LIMIT ${POOL_DEPTH_PAGE}
    ) SELECT max(m.rowid) AS last,count(*) AS n,max(p.liquidity) AS depth FROM page m
      LEFT JOIN pools p ON m.id GLOB 'dex:*:*' AND p.chain=substr(m.id,5,${separator}-1)
      AND p.pool=substr(m.id,5+${separator})`))
    this.largestPoolDepth = db.prepare(`WITH largest AS MATERIALIZED (
      SELECT chain,pool,liquidity FROM pools WHERE liquidity IS NOT NULL ORDER BY liquidity DESC LIMIT 64
    ) SELECT max(p.liquidity) AS depth FROM largest p JOIN markets m ON m.id='dex:'||p.chain||':'||p.pool
    WHERE m.base=? OR m.quote=?`)
  }
  coverage(id, window, now = this.clock()) {
    if (this.halted.has(id)) return 0
    const cache = this.coverageCache(window, now)
    const changed = cache.stale.delete(id)
    if (changed || !cache.markets.has(id)) {
      if (!this.latest) this.checkLatest(now)
      const at = changed ? now : cache.at
      cache.markets.set(id, this.countMarket(id, at - window, at, cache.eligible))
    }
    return cache.markets.get(id) ?? 0
  }
  coverageCache(window, now) {
    let cache = this.covered.get(window)
    // Recount only the markets that actually ask for this window. A scheduler
    // turn can ask for one market on a node which holds tens of thousands.
    if (!cache || now - cache.at >= COVERAGE_TTL_MS) {
      const eligible = new Map()
      cache = { at: now, eligible, stale: new Set(), markets: new Map() }
      this.covered.set(window, cache)
    }
    return cache
  }
  coverageCandidates(now) {
    const ids = new Set()
    for (const window of COVERAGE_WINDOWS) {
      const { stale } = this.coverageCache(window, now)
      if (!this.latest) this.checkLatest(now)
      for (const id of stale) ids.add(id)
      for (const id of this.latest.keys()) if (this.coverage(id, window, now)) ids.add(id)
    }
    return ids
  }
  /** Rows per market since `since` from unmuted, weighted reporters that are this node or proven; a local-only market
   * counts this node's own row. Counted from the in-memory latest rows: the engine_latest query took ~70 ms and every
   * ingest clears the cache (11-20 profile: 37 recounts in 20 s, 13% of the main thread). */
  countCoverage(since, now, eligible = new Map()) {
    if (!this.latest) this.checkLatest(now)
    const counted = new Map()
    for (const market of this.latest.keys()) {
      const n = this.countMarket(market, since, now, eligible)
      if (n) counted.set(market, n)
    }
    return counted
  }
  countMarket(market, since, now, eligible) {
    const rows = this.latest.get(market)
    if (!rows) return 0
    if (this.localOnly(market)) {
      const own = rows.get(this.ownKey)
      if (!own || own.srcTs < since) return 0
      if (!eligible.has(this.ownKey)) {
        const r = this.reputation.get(this.ownKey)
        eligible.set(this.ownKey, (r?.mutedUntil ?? 0) <= now && (r?.weight ?? 1) > 0)
      }
      return Number(eligible.get(this.ownKey))
    }
    let n = 0
    for (const [reporter, row] of rows) {
      if (row.srcTs < since) continue
      let ok = eligible.get(reporter)
      if (ok === undefined) {
        const r = this.reputation.get(reporter)
        ok = (r?.mutedUntil ?? 0) <= now && (r?.weight ?? 1) > 0 &&
          (reporter === this.ownKey || (this.standing.get(reporter)?.agreements ?? 0) >= PROVEN)
        eligible.set(reporter, ok)
      }
      if (!ok) continue
      n++
    }
    return n
  }
  /** A reporter's standing moved: counts that left it out are recounted (a strike clears the cache outright). */
  standingChanged(reporter) {
    for (const cache of this.covered.values()) {
      if (cache.eligible.get(reporter) !== true) {
        this.covered.clear()
        return
      }
    }
  }
  /** After an ingest: only the markets it changed are re-counted, when next asked (a full recount waits for the cache
   * TTL). Clearing the whole cache on every ingest re-counted all 39k markets about twice a second. */
  updateCoverage(markets) {
    for (const cache of this.covered.values()) for (const id of markets) cache.stale.add(id)
  }
  /** This node's own fresh read of a USD- or stablecoin-quoted CEX market: the venue's last / 24 h open. */
  dayRatio(market, now) {
    if (market.exchange === 'subtensor') {
      // A subnet pool's 24 h move in TAO times TAO's own 24 h move gives its move in USD.
      const tick = this.subnetTicks?.get(market.id), tao = this.snapshots.get('bittensor:native')?.change24h
      return tick?.ratio > 0 && now - tick.at <= DAY_TICK_MS && Number.isFinite(tao) ? tick.ratio * (1 + tao / 100) : null
    }
    if (market.kind !== 'cex' || !(market.quote === 'fiat:USD' || this.registry.assets.get(market.quote)?.stable)) return null
    const tick = this.registry.venues.get(market.exchange)?.lastTickers?.get(market.id)
    return tick?.dayRatio > 0 && now - tick.at <= DAY_TICK_MS ? tick.dayRatio : null
  }
  muted(key) {
    return (this.reputation.get(key)?.mutedUntil ?? 0) > this.clock()
  }
  localOnly(id) {
    const market = this.registry.markets.get(id)
    return market?.kind === 'cex' && this.registry.venues.get(market.exchange)?.publishMarketData === false
  }
  isProven(key) {
    return (this.standing.get(key)?.agreements ?? 0) >= PROVEN && !this.muted(key)
  }
  hintStanding(key) {
    return (this.standing.get(key)?.agreements ?? 0) + (this.followed(key) ? 0.25 : 0) -
      (this.reputation.get(key)?.strikes ?? 0)
  }
  requestCheck(market, row, local) {
    const { window } = coverageTarget(this.registry.marketRank(this.registry.markets.get(market)))
    if (Math.min(row.srcTs, local.srcTs) >= this.clock() - window) this.onDisagreement(market)
  }
  compare(market, row, local) {
    if (!row || !local || this.muted(row.reporter)) return
    const now = this.clock()
    const difference = deviation(row.price, local.price)
    const fresh = Math.abs(now - local.srcTs) <= 30_000
    if (difference > 0.03 + 1e-12) this.requestCheck(market, row, local)
    const comparison = this.evidence?.comparisons
    const unchecked = row.id < 0 && comparison ? comparison.check(row) :
      this.check.run({ id: row.id, ordinal: row.ordinal }).changes
    const spot = { localId: local.id, reporter: row.reporter, ordinal: local.ordinal }
    const segmentedSpot = local.id < 0 && comparison
    const newSpot = segmentedSpot ? comparison.spot(market, row.reporter, local) :
      this.spot.run({ ...spot, srcTs: local.srcTs, price: local.price }).changes
    if (newSpot && !segmentedSpot) this.lastSpot.run(market, local.id, row.reporter, local.srcTs, local.seq)
    if (difference > 0.03 + 1e-12) {
      if (!unchecked || !(segmentedSpot ? comparison.strike(market, local, row.reporter) : this.firstStrike.run(spot).changes)) return
      const mute = this.noteCheck(row.reporter, true, now)
      this.recordStrike.run({ key: row.reporter, mute: mute ? now + DAY : 0, now })
      if (mute) this.resetStanding.run(now, row.reporter)
      else this.loseStanding.run(now, row.reporter)
      comparison?.persistGuards(row, local)
      this.covered.clear()
    } else if (newSpot) {
      this.noteCheck(row.reporter, false, now)
      const forgiven = this.forgive.run(row.reporter).changes
      // Only an observation already on file before our independent read can earn credit.
      const agreed = fresh && row.seq < local.seq && difference <= 0.01 + 1e-12 &&
        this.agree.run(row.reporter, now, row.seq, PROVEN).changes
      if (agreed) this.standingChanged(row.reporter)
      if (forgiven || agreed) comparison?.persistGuards(row, local)
    }
  }
  /** False for a peer price over MAGNITUDE times from the recent price, unless a second reporter confirms the level. */
  plausible(reporter, market, price, srcTs, now) {
    if (!this.latest) this.checkLatest(now)
    const rows = this.latest.get(market)
    if (!rows) return true
    const since = now - MAGNITUDE_REFERENCE_MS
    const own = rows.get(this.ownKey)
    // A contemporaneous own read: the 3% spot check in compare() judges the row (and strikes) as before.
    if (own && Math.abs(own.srcTs - srcTs) <= 30_000) return true
    const ownFresh = own && own.srcTs >= since
    let reference = ownFresh ? Number(own.price) : null
    if (reference == null) {
      const others = [...rows].filter(([key, row]) => key !== reporter && row.srcTs >= since && !this.muted(key))
        .map(([, row]) => Number(row.price)).filter(value => value > 0).sort((a, b) => a - b)
      if (!others.length) return true
      reference = others[others.length >> 1]
    }
    const value = Number(price), ratio = value / reference
    if (!(reference > 0) || (ratio <= MAGNITUDE && ratio >= 1 / MAGNITUDE)) return true
    if (ownFresh || !(value > 0)) return false
    const pending = (this.magnitudePending.get(market) ?? []).filter(entry => entry.at >= now - MAGNITUDE_PENDING_MS)
    const confirmed = pending.some(entry => entry.reporter !== reporter &&
      value / entry.price <= MAGNITUDE_CONFIRM && entry.price / value <= MAGNITUDE_CONFIRM)
    if (confirmed) {
      this.magnitudePending.delete(market)
      return true
    }
    pending.push({ reporter, price: value, at: now })
    this.magnitudePending.set(market, pending.slice(-16))
    if (this.magnitudePending.size > 10_000) {
      for (const [key, entries] of this.magnitudePending) {
        if (!entries.some(entry => entry.at >= now - MAGNITUDE_PENDING_MS)) this.magnitudePending.delete(key)
      }
    }
    return false
  }
  /** Record one check of a peer in its rolling hour; true when its disagreements now call for a data mute. */
  noteCheck(reporter, bad, now) {
    let log = this.checkLog.get(reporter)
    if (!log) this.checkLog.set(reporter, log = { at: [], bad: [], strikes: 0 })
    log.at.push(now)
    log.bad.push(bad)
    if (bad) log.strikes++
    while (log.at.length && (log.at[0] < now - STRIKE_WINDOW_MS || log.at.length > CHECK_LOG_CAP)) {
      log.at.shift()
      if (log.bad.shift()) log.strikes--
    }
    return bad && log.strikes >= MUTE_STRIKES && log.strikes >= MUTE_SHARE * log.at.length
  }
  ingest(reporter, wireRows, own, localQuoteVolumes, receivedAt) {
    const now = this.clock()
    if (this.muted(reporter)) return
    if (reporter !== this.ownKey && !this.isProven(reporter)) {
      const count = this.unprovenIngest.admit(reporter, wireRows.length, now)
      if (!count) return
      if (count < wireRows.length) wireRows = wireRows.slice(0, count)
    }
    if (!own || this.halted.size) wireRows = wireRows.filter(([id, , , , bid, ask]) => {
      const market = this.registry.markets.get(id)
      return !this.halted.has(id) && !(market?.kind === 'cex' &&
        zeroTickerBook(this.registry.venues.get(market.exchange), bid, ask))
    })
    if (!own) wireRows = wireRows.filter(([market, price, , , , , srcTs]) => this.plausible(reporter, market, price, srcTs, now))
    if (!wireRows.length) return
    if (!this.evidence || !this.store.inTransaction()) {
      this.store.maintainObservations(now)
      this.evidence?.prepareIngest()
    }
    if (this.evidence && !this.latest) this.checkLatest(now)
    const rows = wireRows.map(row => {
      const [market, price, baseVol, quoteVol, bid, ask, srcTs] = row
      const quote = this.registry.markets.get(market).quote
      const fx = this.snapshots.get(quote)
      const turnover = localQuoteVolumes?.get(row)
      const rate =
        quote === 'fiat:USD'
          ? 1
          : fx && !fx.why.stale && fx.why.fresh && Math.abs(srcTs - fx.at) <= 30000
            ? fx.price
            : null
      return {
        market,
        price,
        srcTs,
        at: receivedAt ?? now,
        reporter,
        baseVol24h: decimal(baseVol),
        quoteVol24hUsd: decimal(quoteVol) ?? (turnover != null && fx?.why.fresh &&
          (fx.why.provenSources > 0 || fx.why.referenceProviders?.length)
          ? multiplyPrice(turnover, fx.priceText ?? fx.price) : null),
        bid: decimal(bid),
        ask: decimal(ask),
        priceUsd: rate === 1 ? price : rate ? multiplyPrice(price, fx.priceText ?? rate) : null,
      }
    })
    const latest = []
    this.store.transaction(() => {
      this.registry.persistAcceptedMarkets?.(rows)
      const activity = new Map()
      const accepted = this.store.insertObservations(rows, row => {
        const { market, srcTs } = row
        if (this.evidence) {
          const old = this.latest.get(market)?.get(reporter)
          if (srcTs > (old?.srcTs ?? -1)) {
            this.setLatest(reporter, row)
            this.store.onRollback(() => {
              const rows = this.latest.get(market)
              if (old) rows.set(reporter, old)
              else {
                rows.delete(reporter)
                if (!rows.size) this.latest.delete(market)
              }
            })
            latest.push(row)
          }
        } else if ((row.ordinal && this.advanceLatest.run(srcTs, market, reporter, row.id, srcTs).changes) ||
            this.updateLatest.run(market, reporter, srcTs, row.id).changes) latest.push(row)
        const { base, quote } = this.registry.markets.get(market)
        for (const id of [base, quote]) {
          if (this.registry.assets.has(id)) activity.set(id, Math.max(srcTs, activity.get(id) ?? 0))
        }
        // Match actual source times. Repeated envelopes and spot checks of the same remote
        // observation cannot accumulate strikes. A later local read also checks earlier peers.
        const min = srcTs - 30_000,
          max = srcTs + 30_000
        if (own) {
          if (this.evidence) {
            for (const [reporter, peer] of this.latest.get(market) ?? []) {
              if (reporter !== this.ownKey && peer.srcTs >= min && peer.srcTs <= max) {
                this.compare(market, { ...peer, id: peer.obsId, market, reporter }, row)
              }
            }
          } else {
            for (const peer of this.peers.all(market, min, max, this.ownKey)) this.compare(market, peer, row)
          }
        } else {
          const local = this.store.nearestObservation(market, this.ownKey, srcTs, 30_000, true)
          const peer = row
          if (local) this.compare(market, peer, local)
          else {
            const latest = this.evidence ? this.latest.get(market)?.get(this.ownKey) : this.lastOwn.get(market, this.ownKey)
            if (latest && peer && deviation(peer.price, latest.price) > 0.03 + 1e-12)
              this.requestCheck(market, peer, latest)
          }
        }
      })
      if (!accepted) return
      for (const [id, at] of activity) this.store.recordMarketActivity(id, at)
      this.dirty = true
    })
    if (!this.evidence) for (const row of latest) this.setLatest(reporter, row)
    if (latest.length) this.updateCoverage(new Set(latest.map(row => row.market)))
  }
  setLatest(reporter, row) {
    if (!this.latest) return
    let rows = this.latest.get(row.market)
    if (!rows) this.latest.set(row.market, rows = new Map())
    rows.set(reporter, { srcTs: row.srcTs, obsId: row.id, price: row.price, bid: row.bid, ask: row.ask,
      baseVol24h: row.baseVol24h, quoteVol24hUsd: row.quoteVol24hUsd,
      ...(this.evidence && { ordinal: row.ordinal, seq: row.seq }) })
  }
  /** Mirror of the prune hook's `DELETE FROM engine_latest WHERE srcTs<?`. */
  *forgetLatest(cutoff) {
    const latest = this.latest
    if (!latest) return
    let visited = 0
    for (const [market, rows] of latest) {
      for (const [reporter, row] of rows) {
        if (row.srcTs < cutoff) rows.delete(reporter)
        if (++visited % 512 === 0) yield
      }
      if (!rows.size && latest.get(market) === rows) latest.delete(market)
    }
  }
  /** Load the latest rows once; afterwards compare checksums every LATEST_CHECK_MS and reload on any drift. */
  checkLatest(now) { finishSteps(this.loadLatestSteps(now)) }
  *loadLatestSteps(now) {
    this.latestChecked = now
    if (this.evidence && this.latest) return
    if (this.latest) {
      const table = this.latestSums.get()
      let n = 0, ts = 0, ids = 0
      for (const rows of this.latest.values()) {
        for (const row of rows.values()) { n++; ts += row.srcTs % SUM_MOD; ids += row.obsId % SUM_MOD }
      }
      if (Number(table.n) === n && Number(table.ts) === ts && Number(table.ids) === ids) return
      this.latestReloads++
    }
    const latest = new Map(), reporters = new Map()
    let n = 0
    for (const { market, reporter, ...row } of this.latestAll.iterate()) {
      const id = this.registry.markets.get(market)?.id ?? market
      let rows = latest.get(id)
      if (!rows) latest.set(id, rows = new Map())
      const shared = reporters.get(reporter)
      if (shared === undefined && reporters.size < 4096) reporters.set(reporter, reporter)
      rows.set(shared ?? reporter, row)
      if (++n % 512 === 0) yield
    }
    this.latest = latest
    if (this.evidence) {
      for (const row of this.evidence.latestQuotes()) {
        const old = latest.get(row.market)?.get(row.reporter)
        if (row.srcTs > (old?.srcTs ?? -1)) this.setLatest(row.reporter, row)
        if (++n % 512 === 0) yield
      }
    }
  }
  poolDepthMap(snapshots) {
    const depths = new Map()
    if (!snapshots.size) return depths
    const rows = snapshots.size <= 8192
      ? this.activePoolDepths.iterate(JSON.stringify([...snapshots.keys()])) : this.poolDepths.iterate()
    for (const { base, quote, liquidity } of rows) {
      if (snapshots.has(base)) depths.set(base, Math.max(depths.get(base) ?? 0, liquidity))
      if (snapshots.has(quote)) depths.set(quote, Math.max(depths.get(quote) ?? 0, liquidity))
    }
    return depths
  }
  *poolDepth(asset, enough) {
    let depth
    for (const query of this.poolPages) {
      let after = -Infinity
      while (!(depth >= enough)) {
        const page = query.get(asset, after)
        if (page.depth != null) depth = Math.max(depth ?? 0, page.depth)
        yield
        if (page.n < POOL_DEPTH_PAGE) break
        after = page.last
      }
    }
    return depth
  }
  *poolDepthPages(assets, enough = Infinity) {
    const depths = new Map()
    for (const asset of assets) {
      const depth = yield* this.poolDepth(asset, enough)
      if (depth != null) depths.set(asset, depth)
    }
    return depths
  }
  poolDepthForAsset(asset) {
    const scan = this.poolDepth(asset, Infinity)
    for (let pages = 0; ; pages++) {
      const step = scan.next()
      if (step.done) return step.value
      // For a widely traded asset, matching any of the largest pools can
      // prove its exact maximum without visiting the rest of its markets.
      if (pages === 2) {
        const { depth } = this.largestPoolDepth.get(asset, asset)
        if (depth !== null) return Math.max(0, depth)
      }
    }
  }
  *poolAdmissionDepths(assets) {
    if (this.store.inTransaction()) return yield* this.poolDepthPages(assets, MARKET_POLICY.minPoolLiquidityUsd)
    const cache = poolAdmissionCache(this.store.writer)
    return yield* cache.read(assets, (asset, threshold) => this.poolDepth(asset, threshold))
  }
  *dexAssets(snapshots) {
    const assets = new Set()
    let n = 0
    for (const m of this.registry.markets.values()) {
      if (++n % 2048 === 0) yield
      if (m.kind !== 'dex') continue
      if (snapshots.has(m.base)) assets.add(m.base)
      if (snapshots.has(m.quote)) assets.add(m.quote)
    }
    return assets
  }
  *visibilityInputs(snapshots, now, prices) {
    const tradedOnDex = new Set(), supportedCex = new Set()
    const supported = new Set(), zeroTurnover = new Map(), lastMarketExpiry = new Map(), turnoverChains = new Set()
    let n = 0
    for (const m of prices.values()) {
      if (++n % 256 === 0) yield
      lastMarketExpiry.set(m.base, Math.max(lastMarketExpiry.get(m.base) ?? 0, m.at + 3 * m.window))
      if (!m.provenAgents.length || now - m.at > Math.min(3 * m.window, MARKET_POLICY.maxPriceAge)) continue
      if (m.kind === 'cex') {
        supportedCex.add(m.base)
        supportedCex.add(m.quote)
      } else if (m.kind === 'dex' && (m.baseVolume > 0 || m.usdVolume > 0)) {
        tradedOnDex.add(m.base)
        tradedOnDex.add(m.quote)
        turnoverChains.add(m.chain)
      }
      const fx = snapshots.get(m.quote)
      if (m.quote !== 'fiat:USD' && !(fx && !fx.why.stale && now - fx.at <= MARKET_POLICY.maxPriceAge &&
          (fx.why.provenSources || fx.why.referenceProviders?.length))) continue
      supported.add(m.base)
      // The aggregate's fresh-source count expires at one target window. A supported quote
      // with zero measured turnover can still establish the price until that market goes stale.
      if (!(m.usdVolume ?? m.baseVolume) && !((fx?.why.alignedSpreadPct ?? fx?.why.spreadPct) > 3)) {
        const usd = m.price * (fx?.price ?? 1)
        const range = zeroTurnover.get(m.base) ?? [usd, usd]
        zeroTurnover.set(m.base, [Math.min(range[0], usd), Math.max(range[1], usd)])
      }
    }
    return { tradedOnDex, supportedCex, supported, zeroTurnover, lastMarketExpiry, turnoverChains }
  }
  *classify(snapshots, now, depths, dexAssets, inputs) {
    const { tradedOnDex, supportedCex, supported, zeroTurnover, lastMarketExpiry, turnoverChains } = inputs
    let n = 0
    for (const p of snapshots.values()) {
      if (++n % 256 === 0) yield
      p.staleSince = null
      const range = zeroTurnover.get(p.asset)
      const confirmed = p.why.provenSources > 0 || p.why.referenceProviders?.length > 0 ||
        (supported.has(p.asset) && (p.why.provenVolume24h > 0 || p.why.suspectVolume24h > 0)) ||
        (!p.why.fresh && range && p.price >= range[0] * (1 - 1e-12) && p.price <= range[1] * (1 + 1e-12))
      if (p.why.stale || now - p.at > MARKET_POLICY.maxPriceAge) {
        p.visibility = 'stale'
        p.staleSince = Math.min(this.persistedPrices.rows.get(p.asset)?.source.staleSince ?? now, p.at + MARKET_POLICY.maxPriceAge,
          lastMarketExpiry.get(p.asset) ?? now)
      } else if (!confirmed) {
        p.visibility = 'unconfirmed'
      } else if (dexAssets.has(p.asset) && !supportedCex.has(p.asset) &&
          // A signed token with a green price and a pool at the depth floor is no dust on a chain where no pool
          // reports turnover (TRON: Tron USDT, $91B, green, $89M pool depth, was hidden as dust). A single thin
          // pool stays dust: its price x supply can be a junk cap.
          (!(p.volume24h > 0 || tradedOnDex.has(p.asset) || (p.trust === 'green' && this.registry.seedIds?.has(p.asset) &&
              !turnoverChains.has(p.asset.split(':', 1)[0]) && depths.get(p.asset) >= MARKET_POLICY.minPoolLiquidityUsd)) ||
            (depths.has(p.asset) && depths.get(p.asset) < MARKET_POLICY.minPoolLiquidityUsd))) {
        p.visibility = 'dust'
      } else {
        p.visibility = 'live'
      }
    }
  }
  /** Volume plausibility (volume-guard.js) on the current market medians, valued at the previous rebuild's rates. */
  guardVolumes(prices = this.marketPrices) {
    const snapshots = this.snapshots
    // A DEX can corroborate turnover only for a base being evaluated on a CEX.
    const cexBases = new Set()
    for (const p of prices.values()) if (p.kind === 'cex') cexBases.add(p.base)
    const rows = []
    for (const p of prices.values()) {
      if (!cexBases.has(p.base)) continue
      const evidence = p.kind === 'cex' ? this.registry.venues.get(p.exchange)?.volumeEvidence?.get(p.id) : null
      const rate = evidence?.book ? quoteRate(snapshots, p.quote) : null
      rows.push({ id: p.id, kind: p.kind, exchange: p.exchange ?? null, base: p.base, quote: p.quote,
        volume: marketUsdVolume(p, snapshots), stock: evidence?.stock === true,
        stable: !!this.registry.assets.get(p.base)?.stable, bookUsd: rate ? evidence.book * rate : null })
    }
    return volumeSuspects(rows, { capUsd: this.guardCap ?? (id => snapshots.get(id)?.marketCap ?? null) })
  }
  get coldRead() { return this.refreshed === -Infinity && (this.deferInitial || this.maxStaleMs > 0) }
  get readSnapshots() { return this.coldRead ? this.persistedPrices.startup : this.snapshots }
  expireVenueContracts(now) {
    for (const venue of this.registry.venues.values()) venue.contracts?.expire(now)
  }
  refresh() {
    const now = this.clock()
    this.expireVenueContracts(now)
    if (this.initializing) return this.readSnapshots
    if (this.coldRead) {
      if (!this.rebuildTimer) this.scheduleRebuild(true)
      return this.readSnapshots
    }
    const halted = this.haltRevision !== this.registry.haltRevision
    // New observations mark the book dirty many times a second on a busy node. With reuse enabled (maxStaleMs > 0, the
    // app) a read returns the last rebuild while it is younger than READ_LIMIT_MS and leaves a due rebuild to the
    // background; maxStaleMs 0 (tests) rebuilds at once. Freshness counts from the END of a rebuild: counted from its
    // start, a rebuild longer than the 1 s clean window was stale on arrival (11-20: USDT page 68 s, ~50 rebuilds).
    if (this.maxStaleMs > 0 && this.refreshed > -Infinity) {
      // A changed halt set (venue reads flip halts constantly with ~80 venues) starts a background rebuild at once; it
      // used to force a synchronous rebuild into the read (owner node 11-20: 0.8-1.3 s requests). So does a rebuild
      // older than READ_LIMIT_MS: the read still answers from the last one instead of freezing the daemon.
      // 11-30: a halt change no longer skips the spacing. Halts flip many times a minute, so "at once" kept a rebuild
      // running back to back (profile: 37% of the main thread vs the 20% target; dashboards took seconds to load).
      // It now waits like any other change; prices are still never older than READ_LIMIT_MS.
      const age = now - this.refreshed
      if (this.rebuildError || age >= this.readLimitMs()) this.scheduleRebuild(true)
      else if (halted || age >= (this.dirty ? this.maxStaleMs : 1000)) this.scheduleRebuild()
      return this.snapshots
    }
    if (!halted && now - this.refreshed < (this.dirty ? this.maxStaleMs : 1000)) return this.snapshots
    return this.rebuildNow(now)
  }
  start(signal) {
    if (this.stopped && this.refreshed === -Infinity) this.firstPublication = Promise.withResolvers()
    this.stopped = false
    const publication = this.firstPublication
    if (this.refreshed === -Infinity) {
      if (signal.aborted) publication.resolve(false)
      else signal.addEventListener('abort', () => publication.resolve(false), { once: true })
    }
    this.scheduleRebuild(true)
  }
  /** A node whose last rebuild cost at least LARGE_REBUILD_MS of main-thread time. */
  large() { return this.rebuildMs >= LARGE_REBUILD_MS }
  /** How old served prices may get before the next rebuild starts at once. */
  readLimitMs() { return this.large() ? LARGE_READ_LIMIT_MS : READ_LIMIT_MS }
  /** A background rebuild, spaced so rebuilds take at most ~1/(1+REBUILD_SPACING) of the main thread. */
  scheduleRebuild(soon = false) {
    if (this.rebuilding || this.stopped || (this.rebuildTimer && (!soon || this.rebuildError))) return
    clearTimeout(this.rebuildTimer)
    const wait = this.rebuildError ? 1000 : soon ? 0 :
      Math.min(this.large() ? LARGE_SPACING_CAP_MS : SPACING_CAP_MS, Math.max(0, this.refreshed + REBUILD_SPACING * this.rebuildMs - this.clock()))
    this.rebuildTimer = setTimeout(() => { this.rebuildTimer = null; this.rebuildSliced() }, wait)
    if (this.refreshed > -Infinity || this.rebuildError) this.rebuildTimer.unref?.()
  }
  /** Run one rebuild in slices of about SLICE_MS. Publish medians, snapshots, ranks, splits and stored prices
   * together before recording candle samples. A failed rebuild is retried in the background. */
  rebuildSliced() {
    if (this.rebuilding || this.stopped) return
    const token = this.rebuilding = { steps: this.rebuildSteps(this.clock(), true) }
    const step = () => {
      if (this.rebuilding !== token || this.stopped) return
      try {
        if (token.steps.next().done) {
          this.rebuilding = null
          this.rebuildError = null
        } else setImmediate(step)
      } catch (error) {
        this.rebuilding = null
        this.rebuildError = error
        if (this.refreshed === -Infinity) this.scheduleRebuild(true)
      }
    }
    step()
  }
  rebuildNow(now) {
    // A sliced rebuild in progress is finished first: it may have swapped its snapshots and still owe their writes.
    const pending = this.rebuilding
    this.rebuilding = null
    if (pending) while (!pending.steps.next().done);
    const steps = this.rebuildSteps(now, false)
    for (;;) {
      const { done, value } = steps.next()
      if (done) {
        this.rebuildError = null
        return value
      }
    }
  }
  stop() {
    this.stopped = true
    this.firstPublication.resolve(false)
    const pending = this.rebuilding
    this.rebuilding = null
    if (pending) {
      let step = pending.steps.return()
      while (!step.done) step = pending.steps.next()
    }
    if (this.stagedBook) {
      finishSteps(this.stagedBook.finish())
      this.stagedBook = null
    }
    clearTimeout(this.rebuildTimer)
    this.rebuildTimer = null
    this.persistedPrices.stop()
  }
  *rebuildSteps(now, sliced) {
    let busy = 0, mark = performance.now()
    if (sliced) this.expireVenueContracts(now)
    // A rebuild that starts after the last one went stale takes larger slices, so readers get fresh prices sooner.
    const sliceMs = now - this.refreshed >= this.readLimitMs() && this.refreshed > -Infinity
      ? Math.max(this.sliceMs, STALE_SLICE_MS) : this.sliceMs
    const late = () => sliced && performance.now() - mark > sliceMs
    const finish = function* (steps) {
      try {
        for (;;) {
          const { done, value } = steps.next()
          if (done) return value
          if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }
        }
      } finally { steps.return?.() }
    }
    // Ingests during a sliced rebuild mark the book dirty again for the next one.
    if (this.stagedBook) {
      yield* finish(this.stagedBook.finish())
      this.stagedBook = null
    }
    if (sliced) this.dirty = false
    this.haltRevision = this.registry.haltRevision
    const references = new Map(), addressRows = new Map()
    const displaySince = now - (this.referenceValidity ?? 600_000)
    const contractSince = now - CONTRACT_REFERENCE_MAX_AGE_MS
    for (const ref of this.referenceRows.all(Math.min(displaySince, contractSince))) {
      if (ref.at >= displaySince) {
        if (!references.has(ref.asset)) references.set(ref.asset, [])
        references.get(ref.asset).push(ref)
      }
      if (ref.at >= contractSince && ref.price > 0 && isAddressProvider(ref.provider)) {
        if (!addressRows.has(ref.asset)) addressRows.set(ref.asset, [])
        addressRows.get(ref.asset).push(ref)
      }
    }
    const contractReferences = new Map()
    for (const [asset, rows] of addressRows) {
      const current = rows.filter(r => now - r.at <= CONTRACT_REFERENCE_FRESH_MS)
      const refs = current.length ? current : rows
      const low = Math.min(...refs.map(r => r.price)), high = Math.max(...refs.map(r => r.price))
      if (high > low * 1.03) continue
      contractReferences.set(asset, {
        at: Math.min(...refs.map(r => r.at)), latestAt: Math.max(...refs.map(r => r.at)),
        price: weightedMedian(refs.map(r => ({ value: r.price, weight: 1 }))),
        providers: refs.map(r => r.provider), fresh: current.length > 0,
      })
    }
    const referencePrices = this.registry.referencePrices(now)
    const review = this.registry.reviewSplits(now, referencePrices, this.snapshots, this.marketPrices, contractReferences)
    const reviewMarkets = new Map()
    for (const [key, base] of review) {
      if (!base) continue
      const contract = isContractSplit(this.registry.splits.get(key)?.reason)
      for (const market of this.registry.splitMarkets(key, base, reviewMarkets, contract)) reviewMarkets.set(market.id, market)
    }
    const prices = new Map()
    const followed = new Map()
    const observed = new Set(), haltedBases = new Set()
    if (!this.latest || now - this.latestChecked >= LATEST_CHECK_MS) this.checkLatest(now)
    const standing = new Map()
    for (const [id, rows] of this.latest) {
      const market = reviewMarkets.get(id) ?? this.registry.markets.get(id)
      if (!market) continue
      if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }
      const eligible = []
      for (const [reporter, l] of rows) {
        let s = standing.get(reporter)
        if (!s) {
          const r = this.reputation.get(reporter)
          standing.set(reporter, s = { weight: r?.weight ?? 1, strikes: r?.strikes ?? 0,
            agreements: this.standing.get(reporter)?.agreements ?? 0, mutedUntil: r?.mutedUntil ?? 0 })
        }
        if (this.halted.has(id) || (market.kind === 'cex' &&
            zeroTickerBook(this.registry.venues.get(market.exchange), l.bid, l.ask))) {
          if (s.mutedUntil <= now && s.weight > 0 &&
              (reporter === this.ownKey || (s.agreements >= PROVEN && !this.localOnly(id))))
            haltedBases.add(market.base)
          continue
        }
        observed.add(market.base)
        if (s.mutedUntil > now || s.weight <= 0) continue
        if (!followed.has(reporter)) followed.set(reporter, this.followed(reporter))
        const own = reporter === this.ownKey
        eligible.push({ market: id, reporter, srcTs: l.srcTs, price: l.price, bid: l.bid, ask: l.ask,
          baseVol24h: l.baseVol24h, quoteVol24hUsd: l.quoteVol24hUsd,
          weight: s.weight * ((followed.get(reporter) ? 1.25 : 1) / (1 + s.strikes)), strikes: s.strikes,
          agreements: s.agreements, mutedUntil: s.mutedUntil, own,
          proven: own || (s.agreements >= PROVEN && !this.localOnly(id)) })
      }
      if (!eligible.length) continue
      const median = marketMedian({ ...market, rank: this.registry.marketRank(market) }, eligible, now)
      if (median) prices.set(id, median)
    }
    if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }
    const anchors = new Map()
    for (const [asset, refs] of references) {
      const token = this.registry.assets.get(asset),
        at = Math.min(...refs.map((r) => r.at))
      // References that disagree say nothing: their median is neither, and an anchor is a conversion rate for every
      // market quoted in the asset (11-20: DexScreener USDT $7.63 vs llama $0.999 made USDT $4.31 and turned BTC red).
      // The asset then resolves from its own markets like any other.
      const low = Math.min(...refs.map((r) => r.price)), high = Math.max(...refs.map((r) => r.price))
      if (high > low * (token?.stable ? 1 + REFERENCE_AGREEMENT.stable : 1 + REFERENCE_AGREEMENT.other)) continue
      const price = weightedMedian(refs.map((r) => ({ value: r.price, weight: 1 })))
      anchors.set(asset, {
        asset,
        at,
        price,
        volume24h: null,
        // A reference price carries no volume, so a total-based cap is not shown from it.
        marketCap: totalCapCheck(token, price * (capSupply(token) ?? NaN), null),
        fdv: token?.totalSupply == null ? null : token.totalSupply * price,
        agents: 0,
        exchanges: 0,
        trust: 'yellow',
        why: {
          agents: 0,
          provenAgents: 0,
          provenSources: 0,
          provenVolume24h: 0,
          exchanges: 0,
          pools: 0,
          independentSources: 0,
          ageMs: now - at,
          fresh: true,
          stale: false,
          spreadPct: null,
          depegs: [],
          referenceProviders: refs.map((r) => r.provider),
        },
      })
    }
    const collisions = new Map()
    const suspects = this.guardVolumes(prices)
    if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }
    const knownContractSplits = new Map(), exchangePrices = new Map(), measuredDepth = new Map()
    for (const [key, split] of this.registry.splits) {
      if (!isContractSplit(split.reason) || review.has(key)) continue
      if (!knownContractSplits.has(split.asset)) knownContractSplits.set(split.asset, [])
      if (split.ratio > 0) knownContractSplits.get(split.asset).push({ value: split.ratio, weight: 1 })
    }
    const hasDepth = market => {
      if (market.kind !== 'dex') return false
      if (!measuredDepth.has(market.id)) {
        const [, chain, pool] = market.id.split(':', 3)
        const depth = this.pricingPoolDepth.get(chain, pool)?.liquidity ?? 0
        measuredDepth.set(market.id, depth >= MARKET_POLICY.minPoolLiquidityUsd)
      }
      return measuredDepth.get(market.id)
    }
    const next = yield* finish(aggregateAssetsSteps(this.registry.assets, prices.values(), now, anchors,
      { pinned: m => this.registry.mapped(m), collisions, referencePrices, contractReferences, dayRatio: m => this.dayRatio(m, now),
        lenders: this.siblings, suspects, hasDepth, previousExchanges: this.exchangePrices, exchangePrices,
        knownContractSplits }))
    const pendingContractSplits = confirmContractSplits(collisions, this.pendingContractSplits, this.registry.splits, now)
    // Candle lookups for the change figures read only history written by earlier rebuilds: done before the last slice.
    const changes = [['change1h', 3600000, '1m', 120000], ['change24h', DAY, '1h', 7200000],
      ['change7d', 7 * DAY, '1h', 7200000]].map(([field, offset, tf, tolerance]) => {
        const at = now - offset
        const width = tf === '1m' ? 60000 : 3600000
        const ts = Math.floor(at / width) * width
        // Each change only reads one bucket at a time. Drop the old bucket
        // together so a rebuild can use the existing asset keys directly.
        let bucket = this.historyCache.get(field)
        if (bucket?.ts !== ts) this.historyCache.set(field, bucket = { ts, entries: new Map() })
        const until = now + (tf === '1h' ? HOURLY_HISTORY_TTL_MS : HISTORY_TTL_MS)
        return { field, tf, at, from: ts - tolerance, to: ts + 1, entries: bucket.entries,
          until, missing: { value: null, until } }
      })
    const history = (asset, cached) => {
      // The older candles behind the live figures barely move between rebuilds.
      const closes = []
      for (const { tf, at, from, to, entries, missing, until } of changes) {
        const hit = cached && entries.get(asset)
        if (hit && hit.until > now) {
          closes.push(hit.value)
          continue
        }
        const close = this.history({ asset, tf, at, from, to })?.close
        const value = close == null ? null : +close
        if (cached) entries.set(asset, value == null ? missing : { value, until })
        closes.push(value)
      }
      return closes
    }
    yield* finish(this.persistedPrices.load())
    // Change figures, history breaks and candle samples: this rebuild's own objects and book-private state only.
    const samples = [], drops = []
    for (const result of next.values()) {
      if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }
      const day = result.dayRatio
      delete result.dayRatio
      if (result.why.heldExchangePrice || (result.why.sourceDisagreement && result.why.referenceProviders?.length)) {
        result.change1h = result.change24h = result.change7d = result.trending = null
        this.historyBreaks.delete(result.asset)
        continue
      }
      const old = history(result.asset, true)
      for (let i = 0; i < changes.length; i++) {
        const close = old[i]
        result[changes[i].field] = close > 0 ? (result.price / close - 1) * 100 : null
      }
      const off = day > 0 && result.change24h != null ? Math.abs(Math.log((1 + result.change24h / 100) / day)) : 0
      // When venues are nearly flat, a double-digit historical move needs much less leeway.
      const flat = day > 0 && Math.abs(Math.log(day)) <= Math.log(FLAT_DAY_FACTOR)
      // Sources that disagree and no venue day move to check against: a history far from the price (often written by
      // markets now excluded, e.g. an exchange ticker that names another token) is withheld, then reset like a break.
      const unchecked = !(day > 0) && !!result.why?.sourceDisagreement && result.change24h != null &&
        Math.abs(Math.log(1 + result.change24h / 100)) > Math.log(HISTORY_BREAK_FACTOR)
      let reset = false
      if (result.trust !== 'red' && (unchecked || off > Math.log(flat ? FLAT_HISTORY_BREAK_FACTOR : HISTORY_BREAK_FACTOR)) &&
          !(this.historyResets.get(result.asset) > now - HISTORY_RESET_GAP_MS)) {
        const since = this.historyBreaks.get(result.asset) ?? now
        this.historyBreaks.set(result.asset, since)
        if (now - since >= HISTORY_BREAK_MS) {
          drops.push(result.asset)
          reset = true
        }
      } else this.historyBreaks.delete(result.asset)
      if (day > 0 && (result.change24h == null ||
          off > Math.log(flat ? FLAT_DAY_CHECK_FACTOR : DAY_CHECK_FACTOR))) {
        // The history disagrees with the venues (or is missing): their move stands; the 7 d figure rests on the
        // same history, so it is withheld until it agrees again.
        if (result.change24h != null) result.change7d = null
        result.change24h = (day - 1) * 100
      }
      if (reset) result.change1h = result.change7d = null
      if (unchecked) result.change1h = result.change24h = result.change7d = null
      result.trending = Math.log1p(result.volume24h) * (1 + Math.abs(result.change24h ?? 0) / 100)
      const previous = this.snapshots.get(result.asset)
      // Candles chart the aggregated price only, never raw quotes (a dead pair would draw false wicks).
      const sample = result.priceText ?? decimal(result.price)
      if (
        sample != null &&
        result.trust !== 'red' &&
        !result.why?.stale &&
        result.at <= now &&
        (reset || !previous || result.at !== previous.at || result.priceText !== previous.priceText)
      )
        samples.push({ asset: result.asset, price: sample, at: result.at })
    }
    for (const { entries } of changes) {
      if (entries.size <= 4 * next.size) continue
      let n = 0
      for (const [asset, hit] of entries) {
        if (hit.until <= now) entries.delete(asset)
        if (++n % 256 === 0 && late()) { busy += performance.now() - mark; yield; mark = performance.now() }
      }
    }

    const aggregated = new Map(next)
    const retired = new Set(), staleRanks = new Set()
    let inputs = yield* finish(this.visibilityInputs(aggregated, now, prices))
    const staleHistory = asset => this.store.hasCandles(asset) ? history(asset, false) : NO_HISTORICAL_CLOSES
    const addFallback = (asset, entry) => {
      next.set(asset, this.persistedPrices.fallback(asset, entry, now, inputs.lastMarketExpiry.get(asset), staleHistory))
    }
    let n = 0
    const shouldRetire = asset => observed.has(asset) && !haltedBases.has(asset)
    for (const [asset, entry] of this.persistedPrices.rows) {
      if (++n % 128 === 0 && late()) { busy += performance.now() - mark; yield; mark = performance.now() }
      if (aggregated.has(asset)) {
        entry.snapshot = null
        entry.basedOn = null
        entry.refreshAt = null
        continue
      }
      // A remaining fiat-only market may still trade without a live USD conversion.
      if (shouldRetire(asset)) {
        retired.add(asset)
        continue
      }
      if (this.registry.assets.get(asset)?.rank != null) staleRanks.add(asset)
      if (this.historyBreaks.size) this.historyBreaks.delete(asset)
      addFallback(asset, entry)
    }

    // Only an aggregate can be classified as live or dust. Persisted fallbacks are always stale.
    const dexAssets = yield* finish(this.dexAssets(aggregated))
    const depths = !sliced && next.size <= 8192 ? this.poolDepthMap(next)
      : yield* finish(this.poolAdmissionDepths(dexAssets))
    const splitting = this.registry.splitsPending(collisions, review)
    const changed = new Map()
    function* priceWrites(results) {
      for (const result of results) yield { ...result, price: result.priceText ?? decimal(result.price) }
    }
    const collectChanges = function* () {
      let n = 0
      for (const result of aggregated.values()) {
        if (++n % 256 === 0) yield
        const previous = this.snapshots.get(result.asset)
        if (
          !previous ||
          result.visibility !== previous.visibility ||
          result.staleSince !== previous.staleSince ||
          result.price !== previous.price ||
          result.priceText !== previous.priceText ||
          result.trust !== previous.trust ||
          result.at !== previous.at ||
          result.marketCap !== previous.marketCap ||
          result.fdv !== previous.fdv ||
          result.exchanges !== previous.exchanges ||
          result.agents !== previous.agents ||
          result.volume24h !== previous.volume24h ||
          result.change24h !== previous.change24h ||
          result.change1h !== previous.change1h ||
          result.change7d !== previous.change7d
        ) {
          if ((result.priceText ?? decimal(result.price)) != null) changed.set(result.asset, result)
        }
      }
    }.bind(this)
    if (!splitting) {
      yield* finish(this.classify(aggregated, now, depths, dexAssets, inputs))
      yield* finish(collectChanges())
    }
    if (sliced) { busy += performance.now() - mark; yield; mark = performance.now() }
    // Include independent price edits (such as a supply cap expiry) which happened
    // after the persisted rows were read. Both the fallback and its write use the new row.
    this.store.deferred?.relieve()
    const refreshFallback = asset => {
      if (aggregated.has(asset)) return
      const entry = this.persistedPrices.reload(asset)
      if (!entry || shouldRetire(asset)) {
        next.delete(asset)
        staleRanks.delete(asset)
        if (entry) retired.add(asset)
        else retired.delete(asset)
        return
      }
      retired.delete(asset)
      if (this.registry.assets.get(asset)?.rank != null) staleRanks.add(asset)
      else staleRanks.delete(asset)
      addFallback(asset, entry)
    }
    const staged = sliced ? this.store.stageBook?.() : undefined
    this.stagedBook = staged
    let fallbackChanges = new Set()
    const unwatch = staged && this.store.watchPriceChanges(asset => {
      if (!aggregated.has(asset)) fallbackChanges.add(asset)
    })
    const priceOrder = (a, b) => a.asset < b.asset ? -1 : Number(a.asset !== b.asset)
    try {
      yield* finish((function* (dirty) {
        let n = 0
        for (const asset of dirty) {
          refreshFallback(asset)
          if (++n % 128 === 0) yield
        }
      })(this.persistedPrices.dirty))
      const durable = this.registry.durableSplits(collisions)
      const reviseVisibility = function* () {
        const before = inputs.lastMarketExpiry
        inputs = yield* this.visibilityInputs(aggregated, now, prices)
        yield* this.classify(aggregated, now, depths, dexAssets, inputs)
        yield* collectChanges()
        let n = 0
        for (const [asset, entry] of this.persistedPrices.rows) {
          if (++n % 256 === 0) yield
          if ((before.has(asset) || inputs.lastMarketExpiry.has(asset)) && next.has(asset) && !aggregated.has(asset)) {
            addFallback(asset, entry)
          }
        }
      }.bind(this)
      let plan
      if (staged) {
        if (splitting) {
          yield* finish(this.registry.previewSplitPrices(durable, prices, reviewMarkets))
          yield* finish(reviseVisibility())
        }
        let n = 0
        for (const [asset, result] of next) {
          if (++n % 256 === 0 && late()) { busy += performance.now() - mark; yield; mark = performance.now() }
          if (!aggregated.has(asset) && this.persistedPrices.rows.get(asset)?.needsWrite) changed.set(result.asset, result)
        }
        const ordered = yield* finish(sortSlices([...changed.values()], priceOrder))
        const entries = function* () {
          for (const row of priceWrites(ordered)) yield [row.asset, row]
          for (const asset of retired) yield [asset, null]
        }
        yield* finish(writeSlices(entries(), this.store.transaction, ([asset, row]) => staged.price(asset, row)))
        plan = yield* finish(this.registry.rankPlan(aggregated, prices, now, suspects, staleRanks))
        yield* finish(writeSlices(plan.updates, this.store.transaction, ([asset, rank]) => staged.rank(asset, rank)))
        // Independent edits can arrive as prices and ranks are staged. Refresh
        // only those fallback rows again before making the stage visible.
        while (fallbackChanges.size) {
          const pending = fallbackChanges
          fallbackChanges = new Set()
          yield* finish(writeSlices(pending, this.store.transaction, asset => {
            refreshFallback(asset)
            const result = next.get(asset)
            if (result && this.persistedPrices.rows.get(asset)?.needsWrite) {
              changed.set(asset, result)
              staged.price(asset, { ...result, price: result.priceText ?? decimal(result.price) })
            } else {
              changed.delete(asset)
              if (retired.has(asset)) staged.price(asset, null)
              else staged.unprice(asset)
            }
            if (staleRanks.has(asset) && !this.registry.fixedRanks.has(asset)) {
              plan.updates.set(asset, null)
              staged.rank(asset, null)
            } else if (plan.updates.delete(asset)) staged.unrank(asset)
          }))
        }
      }

      // The registry commits its identities before any reader can see the new book.
      this.store.transaction(() => {
        this.registry.applySplits(collisions, staged ? null : prices, now, review, durable)
        if (!staged) {
          if (splitting) finishSteps(reviseVisibility())
          for (const [asset, result] of next) {
            if (!aggregated.has(asset) && this.persistedPrices.rows.get(asset)?.needsWrite) changed.set(result.asset, result)
          }
          if (changed.size) {
            const ordered = this.evidence ? [...changed.values()].sort(priceOrder) : changed.values()
            this.store.upsertPrices(priceWrites(ordered), { replace: true })
          }
          for (const id of retired) this.store.removePrice(id)
        }
        this.registry.rankMarkets(aggregated, prices, now, suspects, staleRanks, plan, !!staged)
      })
      staged?.publish()
      this.marketPrices = prices
      this.volumeSuspects = suspects
      this.collisions = collisions
      this.exchangePrices = exchangePrices
      this.pendingContractSplits = pendingContractSplits
      this.snapshots = next
      this.persistedPrices.publication.at = now
      this.refreshed = this.clock()
      this.firstPublication.resolve(true)
      if (!sliced) this.dirty = false
    } finally {
      unwatch?.()
      if (staged) yield* finish(staged.finish())
      this.stagedBook = null
    }
    if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }

    // Candle history is read before publication and recorded afterward as before.
    const ops = []
    if (this.evidence) samples.sort((a, b) => a.asset < b.asset ? -1 : Number(a.asset !== b.asset))
    for (const asset of drops) ops.push(() => this.store.clearCandles(asset))
    const firstSample = ops.length
    for (let i = 0; i < samples.length; i += 200) {
      const chunk = samples.slice(i, i + 200)
      ops.push(() => this.store.recordPrices(chunk))
    }
    for (let i = 0; i < ops.length;) {
      this.store.deferred?.relieve()
      if (sliced) yield* finish(this.store.relieveCandleSteps())
      else this.store.relieveCandleProjection()
      // A synchronous startup rebuild also needs to give a wide candle book
      // a chance to drain its bounded projection between groups of samples.
      let end = ops.length
      if (this.evidence) {
        if (i < firstSample) end = Math.min(firstSample, i + 64)
        else end = Math.min(end, i + 16)
      }
      const start = i
      this.store.transaction(() => {
        while (i < end) {
          ops[i++]()
          if (late()) break
        }
      })
      for (let j = start; j < Math.min(i, firstSample); j++) {
        const asset = drops[j]
        this.historyBreaks.delete(asset)
        this.historyResets.set(asset, now)
        for (const { entries } of changes) entries.delete(asset)
      }
      if (i < ops.length) { busy += performance.now() - mark; yield; mark = performance.now() }
    }
    for (const result of changed.values()) {
      this.onPrice(result)
      if (late()) { busy += performance.now() - mark; yield; mark = performance.now() }
    }
    this.rebuildMs = busy + performance.now() - mark
    return next
  }
}
