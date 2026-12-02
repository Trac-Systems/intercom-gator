import { setImmediate } from 'node:timers/promises'
import { joinBookPrices, MARKET_POLICY, projectedPrice } from '../../../store/src/markets.js'
import { POOL_PIN_LIMIT, poolRelevance, trackedPools } from './split.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const PAGE_SIZE = 256
const CORE_SIZE = 4

const soloOrder = (a, b) => b.pinned - a.pinned || b.score - a.score || b.listed - a.listed ||
  (a.pool < b.pool ? -1 : Number(a.pool !== b.pool))
const best = (current, page, limit, order) => current.concat(page).sort(order).slice(0, limit)
const marketId = row => row.id

// Bound the primary-key range before the joins. A filtered page could otherwise scan the rest of the chain
// in one turn if most of its pools have no registered market or are peer hints.
const page = `WITH page AS MATERIALIZED (
  SELECT * FROM pools WHERE chain=$chain AND pool>$after ORDER BY pool LIMIT ${PAGE_SIZE})`
const pinned = `(EXISTS (SELECT 1 FROM watchlist WHERE asset IN (m.base,m.quote))
  OR EXISTS (SELECT 1 FROM portfolio WHERE asset IN (m.base,m.quote))) AS pinned`

export class TradePoolPlan {
  constructor(store, chain, limit, profile, clock) {
    Object.assign(this, { chain, limit, clock, pinLimit: POOL_PIN_LIMIT[profile] ?? POOL_PIN_LIMIT.normal })
    const db = store.reader
    // Read the effective price through the point indexes, without materializing the price projection.
    const price = field => store.evidence ? projectedPrice(field, 'px', 'pd', 'pb') : 'px.' + field
    // Apply the market and time bounds inside both branches of the segmented trade view.
    // An outer filter can make SQLite build an automatic index over the whole view on every page.
    const trades = table => `SELECT baseVolume FROM ${table} WHERE market=m.id AND at >= $tradeFrom`
    const turnover = trades('main.engine_trades') + (store.deferred
      ? ' UNION ALL ' + trades('trade_buffer.pending_trades') : '')
    // CEX IDs use the cex: prefix. Seek directly to those links so an unlisted base with many
    // DEX pools does not walk its entire asset_markets range for every pool.
    this.soloPage = db.prepare(`${page}, candidates AS MATERIALIZED (
      SELECT p.*,m.id,${pinned},
        EXISTS (SELECT 1 FROM asset_markets a CROSS JOIN markets c ON c.id=a.market
          WHERE a.asset=m.base AND a.market>='cex:' AND a.market<'cex;' AND c.kind='cex') AS listed,
        CASE WHEN ${price('at')} >= $priceFrom AND ${price('trust')} <> 'red' THEN
          (SELECT sum(baseVolume) FROM (${turnover})) * ${price('priceReal')}
        END AS turnoverUsd
      FROM page p LEFT JOIN engine_market_data d ON d.market='dex:'||p.chain||':'||p.pool AND d.fromHint=0
      LEFT JOIN markets m ON m.id=d.market LEFT JOIN main.prices px ON px.asset=m.base
      ${store.evidence ? 'LEFT JOIN price_buffer.price_deltas pd ON pd.asset=m.base ' + joinBookPrices('m.base', 'pb') : ''})
      SELECT *,max(coalesce(liquidity,0),coalesce(turnoverUsd,0)) * (1 + listed) AS score
      FROM candidates ORDER BY pool`)
    this.splitPage = db.prepare(`${page}
      SELECT p.*,m.id,m.base,m.quote,d.fromHint,k.spacing,k.stable,${pinned},
        (coalesce(${store.evidence ? 'segment_asset_rank(a.id,a.rank)' : 'a.rank'},999999)<=50) AS topRanked
      FROM page p LEFT JOIN engine_market_data d ON d.market='dex:'||p.chain||':'||p.pool
      LEFT JOIN markets m ON m.id=d.market LEFT JOIN assets a ON a.id=m.base
      LEFT JOIN engine_pool_parameters k USING(chain,pool) ORDER BY p.pool`)
    this.scan = db.prepare(`SELECT d.fromHint,s.block AS scanned,s.polled FROM pools p
      JOIN engine_market_data d ON d.market='dex:'||p.chain||':'||p.pool
      LEFT JOIN engine_pool_scans s USING(chain,pool) WHERE p.chain=? AND p.pool=?`)
  }

  async select(roster, focus) {
    const now = this.clock(), hour = Math.floor(now / HOUR), split = roster?.split
    const key = split ? roster.version + '/' + hour : 'solo'
    if (this.cached?.key !== key || this.cached.until <= now) {
      const cached = { key, until: Infinity }
      this.cached = cached
      cached.rows = (split ? this.split(now, roster, focus, hour) : this.solo(now)).then(rows => {
        // An empty local set should be reconsidered as soon as a pool is independently discovered.
        cached.until = this.clock() + (split ? 2 : rows.length ? 5 : 0) * MINUTE
        return rows
      }, error => {
        if (this.cached === cached) this.cached = null
        throw error
      })
    }
    const rows = await this.cached.rows, selected = []
    // Scan cursors and origin are live even while the ranking is cached.
    for (const row of rows) {
      const scan = this.scan.get(this.chain.id, row.pool)
      if (scan && (split || !scan.fromHint)) selected.push({ ...row, ...scan })
    }
    return selected
  }

  async *pages(statement, params) {
    let after = ''
    for (;;) {
      const rows = statement.all({ ...params, chain: this.chain.id, after })
      if (rows.length === PAGE_SIZE) after = rows.at(-1).pool
      yield rows
      if (rows.length < PAGE_SIZE) return
      await setImmediate()
    }
  }

  async solo(now) {
    let rows = []
    for await (const page of this.pages(this.soloPage, { tradeFrom: now - DAY, priceFrom: now - MARKET_POLICY.maxPriceAge }))
      rows = best(rows, page.filter(p => p.id), this.limit, soloOrder)
    return rows
  }

  async split(now, roster, focus, hour) {
    let core = [], pins = [], tail = []
    const reserve = this.limit + CORE_SIZE + this.pinLimit
    for await (const page of this.pages(this.splitPage)) {
      const eligible = page.filter(p => p.id && this.chain.deployments.some(d => d.name === p.dex && d.kind === p.kind))
      core = best(core, eligible, CORE_SIZE, poolRelevance)
      pins = best(pins, eligible.filter(p => p.pinned || focus?.market(p.id, now)), this.pinLimit, poolRelevance)
      // Some hourly winners may end up in the core or the pinned set. Retain enough alternatives
      // to replace every such pool when the full chain's core and pins are known.
      tail = trackedPools(roster.partition(tail.concat(eligible), marketId, 0), reserve, hour, roster.own)
    }
    const shared = new Map(core.concat(pins).map(p => [p.id, p]))
    core = [...shared.values()].sort(poolRelevance)
    return trackedPools({ core, tail: tail.filter(p => !shared.has(p.id)), id: marketId }, this.limit, hour, roster.own)
  }
}
