import { setImmediate } from 'node:timers/promises'
import { seedPair } from './seed-identity.js'
import { POOL_PIN_LIMIT, ReporterSlice, nextPoolPage } from './split.js'
import { PLAN_CHUNK, PagedPoolPlan, PoolPlanRows } from './pool-plan.js'
import { STATE_KINDS } from '../sources/evm-abi.js'
import { PROVEN } from '../aggregate/book.js'
import { RateLimited } from '../scheduler/index.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
// Reuse the relevance inputs across the more frequent roster and focus updates.
export const PLAN_ROWS_TTL = 5 * MINUTE
export { PLAN_CHUNK }

/** Scheduling inputs are registered markets and local reporter standing. No network messages or RPCs for membership. */
export class DexCoverage {
  constructor(engine) {
    this.engine = engine
    const db = engine.store.reader
    const evidence = engine.store.evidence
    this.reporters = db.prepare(`SELECT s.reporter FROM engine_standing s
      ${evidence ? 'LEFT ' : ''}JOIN store_reporters_seen r USING(reporter)
      LEFT JOIN reporters p ON p.key=s.reporter WHERE s.agreements>=? AND
      ${evidence ? 'segment_reporter_seen(s.reporter,r.at)' : 'r.at'}>=?
      AND coalesce(p.weight,1)>0 AND coalesce(p.mutedUntil,0)<=? ORDER BY s.reporter`)
    this.known = db.prepare(`SELECT 1 FROM pools p JOIN engine_market_data d
      ON d.market='dex:'||p.chain||':'||p.pool WHERE p.chain=? LIMIT 1`)
    const pinned = `(EXISTS (SELECT 1 FROM watchlist WHERE asset IN (m.base,m.quote))
      OR EXISTS (SELECT 1 FROM portfolio WHERE asset IN (m.base,m.quote))) AS pinned`
    const ranked = `(coalesce(${evidence ? 'segment_asset_rank(a.id,a.rank)' : 'a.rank'},999999)<=50) AS topRanked`
    // Limit the raw primary-key scan before filtering or joining. A sparse lane
    // or a chain with few registered pools still advances in bounded batches.
    this.poolPage = db.prepare(`WITH page AS MATERIALIZED (
      SELECT chain,pool,dex,kind,liquidity FROM pools WHERE chain=$chain AND pool>$after ORDER BY pool LIMIT ${PLAN_CHUNK})
      SELECT p.pool,p.dex,p.kind,p.liquidity,d.market AS id,${pinned},${ranked}
      FROM page p LEFT JOIN markets m ON ($dex IS NULL OR p.dex=$dex) AND m.id='dex:'||p.chain||':'||p.pool
      LEFT JOIN engine_market_data d ON d.market=m.id LEFT JOIN assets a ON a.id=m.base ORDER BY p.pool`)
    this.poolDetails = db.prepare(`SELECT p.*,m.id,m.base,m.quote,d.fromHint,k.spacing,k.stable,${pinned},${ranked}
      FROM pools p JOIN markets m ON m.id='dex:'||p.chain||':'||p.pool JOIN engine_market_data d ON d.market=m.id
      LEFT JOIN assets a ON a.id=m.base LEFT JOIN engine_pool_parameters k USING(chain,pool)
      WHERE p.chain=? AND p.pool=?`)
    this.nextHint = db.prepare(`SELECT m.id,m.chain,m.exchange FROM engine_market_data d JOIN markets m ON m.id=d.market
      WHERE d.market>? AND d.market<'dex;' AND d.fromHint=1 ORDER BY d.market LIMIT 1`)
    this.historical = db.prepare('SELECT 1 FROM engine_history_pools WHERE chain=? AND pool=?')
    this.plans = new Map()
    this.announced = new Map()
    this.announcementAt = -Infinity
    this.checkAt = -Infinity
  }

  members() {
    const now = this.engine.clock()
    if (now >= this.checkAt) {
      const members = this.reporters.all(PROVEN, now - 30 * MINUTE, now).map(r => r.reporter)
      const next = new ReporterSlice(this.engine.transport.publicKey, members)
      if (!this.slice || this.slice.version !== next.version || !next.split) this.slice = next
      this.checkAt = now + MINUTE
    }
    return this.slice
  }

  /** Give cold receivers the signed-pair preimage of an independently seeded pool. The hourly cooldown,
   * one send per 15 seconds and the bounded map apply across all chains and both state and seed batches. */
  announceSeeds(source, rows) {
    const { transport, clock } = this.engine, now = clock()
    if (!this.engine.active || now < this.announcementAt || !this.members().split) return
    for (const [id] of rows) {
      if ((this.announced.get(id) ?? -Infinity) > now - HOUR) continue
      const p = source.poolInfo.get(source.chain.id, id.split(':')[2])
      if (!p || p.fromHint || p.tx || !seedPair(source, p) || this.historical.get(p.chain,p.pool)) continue
      const { chain, pool, dex, kind, token0, token1 } = p
      this.announcementAt = now + 15_000
      if (transport.send('gator/new', { t: 'pool', v: 1, chain, pool, dex, kind, token0, token1, block: null, tx: null })) {
        this.announced.delete(id)
        if (this.announced.size >= 256) this.announced.delete(this.announced.keys().next().value)
        this.announced.set(id, now)
      }
      break
    }
  }

  /** Small networks keep all existing priorities. Use a spare scheduler slot for verified remote discoveries. */
  installBacklogJob() {
    const { scheduler, store, budget } = this.engine
    const cursor = 'dex-coverage/idle'
    scheduler.add({ id: 'dex:backlog', idleOnly: true, interval: MINUTE,
      ready: () => !this.members().split && budget.used < budget.limit / 2,
      run: async () => {
        if (!this.engine.hints.size) this.engine.storedDiscoveries.enqueue()
        const last = store.getSetting(cursor) ?? 'dex:'
        const row = this.nextHint.get(last) ?? this.nextHint.get('dex:')
        if (!row) return
        try {
          const evm = this.engine.evm.get(row.chain)
          if (evm) await evm.spotCheck(row.id, evm.rpc.publicOnly)
          else if (scheduler.jobs.has('sol:' + row.exchange))
            await this.engine.solanaReaders.get(row.exchange)?.spotCheck(row.id)
        } catch (error) {
          if (!(error instanceof RateLimited)) store.setSetting(cursor, row.id)
          throw error
        }
        store.setSetting(cursor, row.id)
      },
    })
  }

  /** A cold read or roster change waits for the current layout. A row refresh can serve the previous layout meanwhile. */
  plan(chain, lane, accepts, dex = null) {
    const roster = this.members(), key = [chain, lane, dex].join('/'), now = this.engine.clock()
    let cached = this.plans.get(key)
    if (!cached) this.plans.set(key, cached = { rowsUntil: 0, until: 0, retryAt: 0 })
    const refresh = !cached.rows || cached.rowsUntil <= now
    const current = cached.plan?.roster.version === roster.version
    if (!cached.loading && (!current || (now >= cached.retryAt && (refresh || now >= cached.until)))) {
      cached.loading = this.refreshPlan(cached, chain, dex, accepts, roster, now, refresh).finally(() => {
        cached.loading = null
      })
      cached.loading.catch(() => { cached.retryAt = this.engine.clock() + MINUTE })
    }
    if (current && (refresh || now < cached.until || now < cached.retryAt)) return cached.plan
    return cached.loading.then(() => cached.closed ? null : this.plan(chain, lane, accepts, dex))
  }

  async refreshPlan(cached, chain, dex, accepts, roster, now, refresh) {
    const rows = refresh ? new PoolPlanRows() : cached.rows
    let plan
    try {
      if (refresh) {
        let after = ''
        while (!cached.closed) {
          const page = this.poolPage.all({ chain, dex, after })
          rows.add(page, accepts)
          if (page.length < PLAN_CHUNK) break
          after = page.at(-1).pool
          await setImmediate()
        }
      }
      if (cached.closed) return
      plan = new PagedPoolPlan(chain, roster)
      await plan.build(rows, POOL_PIN_LIMIT[this.engine.profile], id => this.engine.scheduler.focus?.market(id, now),
        () => cached.closed)
      if (cached.closed) return
      const completed = this.engine.clock()
      if (refresh) {
        cached.rows?.close()
        Object.assign(cached, { rows, rowsUntil: completed + PLAN_ROWS_TTL })
      }
      cached.plan?.close()
      Object.assign(cached, { plan, until: completed + 2 * MINUTE, retryAt: 0 })
    } finally {
      if (refresh && cached.rows !== rows) rows.close()
      if (plan && cached.plan !== plan) plan.close()
    }
  }

  stop() {
    const pending = []
    for (const cached of this.plans.values()) {
      cached.closed = true
      cached.plan?.close()
      cached.rows?.close()
      if (cached.loading) pending.push(cached.loading)
    }
    this.plans.clear()
    return Promise.allSettled(pending)
  }

  trades(source) {
    return source.tradePlan.select(this.members(), this.engine.scheduler.focus)
  }

  /** Advance only after completion. Retry the same selection on a budget deferral and rotate past broken pools. */
  async readPage(chain, lane, accepts, limit, read, dex = null) {
    if (this.engine.abort?.signal.aborted) return 0
    const pending = this.plan(chain, lane, accepts, dex)
    const plan = pending instanceof Promise ? await pending : pending
    if (!plan || this.engine.abort?.signal.aborted) return 0
    const { store, book } = this.engine
    const key = 'dex-coverage/' + chain + '/' + lane
    const dexKey = dex == null ? key : key + '/' + dex
    // Existing venue lanes used the venue itself as the lane name.
    const saved = store.getSetting(dexKey) ?? (lane === dex ? store.getSetting(key) : null)
    const { rows: selected, next } = nextPoolPage(plan, limit, saved ?? {}, p => book.coverage(p.id, HOUR) > 0)
    const rows = []
    for (const { pool } of selected) {
      const row = this.poolDetails.get(chain, pool)
      if (row && (dex == null || row.dex === dex) && accepts(row)) rows.push(row)
    }
    try {
      if (rows.length) await read(rows)
    } catch (error) {
      if (!(error instanceof RateLimited)) store.setSetting(dexKey, next)
      throw error
    }
    store.setSetting(dexKey, next)
    return rows.length
  }

  state(source, limit) {
    return this.readPage(source.chain.id, 'state', p => STATE_KINDS.includes(p.kind), limit,
      rows => source.readPoolState(rows, rows.some(p => p.fromHint) ? source.rpc.publicOnly : source.rpc))
  }
}
