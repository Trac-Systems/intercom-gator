import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { MARKET_POLICY } from '../../store/src/markets.js'
import { DexCoverage } from '../src/coverage/dex.js'
import { POOL_PIN_LIMIT, ReporterSlice, poolRelevance, trackedPools } from '../src/coverage/split.js'
import { migrations } from '../src/schema.js'
import { EvmSource } from '../src/sources/evm.js'
import { openStore } from './store-fixture.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const start = Date.UTC(2026, 11, 1)
const pool = n => '0x' + n.toString(16).padStart(40, '0')
const id = n => 'dex:test:' + pool(n)
const key = n => n.toString(16).padStart(64, '0')

function fixture(t, { count = 900, bases = 106, busyTrades = 0, profile = 'small' } = {}) {
  let now = start
  const clock = () => now
  const store = openStore({ file: ':memory:', migrations, profile, clock, segmented: true })
  t.after(() => store.close())
  const db = store.writer
  const chain = { id: 'test', quotes: [], events: {}, range: 20,
    deployments: [{ address: pool(0), name: 'factory', kind: 'v2', topics: ['swap'] }] }
  const focus = { market: market => market === id(10) }
  const coverage = new DexCoverage({ store, clock, profile, scheduler: { focus }, transport: { publicKey: key(1) } })
  let roster = new ReporterSlice(key(1), [])
  coverage.members = () => roster
  const source = new EvmSource({ chain, store, clock, coverage })

  store.transaction(() => {
    db.exec(`
      CREATE TEMP TABLE fixture_pools AS WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<${count})
      SELECT n, printf('0x%040x',n) AS pool, printf('dex:test:0x%040x',n) AS id,
        CASE WHEN n<=9 THEN 'test:token' || n WHEN n%100<88 THEN 'test:token' || (10+n%(${bases}-9))
          WHEN n%100=99 THEN 'test:token9' ELSE 'test:token2' END AS base FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<${bases})
      INSERT INTO assets (id,chain,address,symbol,name,rank)
        SELECT 'test:token'||n,'test','t'||n,'T'||n,'Token '||n,CASE WHEN n%13=0 OR n=1 THEN n END FROM seq;
      INSERT INTO assets (id,chain,address,symbol,name) VALUES ('test:quote','test','q','Q','Quote'),
        ('test:pinnedQuote','test','pq','PQ','Pinned quote');
      INSERT INTO watchlist VALUES ('test:token6',${start});
      INSERT INTO portfolio VALUES ('test:pinnedQuote','','1');
      INSERT INTO markets (id,kind,exchange,base,quote)
        VALUES ('cex:venue:T2-Q','cex','venue','test:token2','test:quote');
      INSERT INTO markets (id,kind,exchange,chain,base,quote)
        SELECT id,'dex','factory','test',base,CASE WHEN n=7 THEN 'test:pinnedQuote' ELSE 'test:quote' END
        FROM fixture_pools WHERE n%97<>0;
      INSERT INTO asset_markets SELECT base,id FROM markets;
      INSERT INTO engine_market_data (market,fromHint)
        SELECT id, n=8 OR n%11=0 FROM fixture_pools WHERE n%97<>0;
      INSERT INTO pools (chain,pool,dex,kind,token0,token1,firstSeen,liquidity)
        SELECT 'test',pool,CASE WHEN n=9 OR n%51=0 THEN 'retired' ELSE 'factory' END,'v2','t','q',${start},
          CASE n WHEN 1 THEN 200000 WHEN 2 THEN 100000 WHEN 3 THEN 200000 WHEN 4 THEN 200000
            WHEN 5 THEN NULL WHEN 8 THEN 9000000 WHEN 9 THEN 300000 ELSE n%80*100 END
        FROM fixture_pools;
      INSERT INTO main.prices (asset,price,at,trust) SELECT id,'2',${start},'green' FROM assets;
      INSERT INTO main.engine_trades
        SELECT id,n,0,${start},CASE WHEN n IN (3,4,5) THEN 1000000 ELSE n%100 END
        FROM fixture_pools WHERE n%97<>0;
      INSERT INTO main.engine_trades VALUES ('${id(1)}',1,1,${start - DAY - 1},10000000);
      DROP TABLE fixture_pools;
    `)
    if (busyTrades) db.exec(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<${busyTrades})
      INSERT INTO main.engine_trades
        SELECT printf('dex:test:0x%040x',10+n%17),${count}+n,0,${start}-(n%86400)*1000,0.25 FROM seq
    `)
    for (const [asset, at, trust] of [['test:token3', start - HOUR - 1, 'green'], ['test:token4', start, 'red']])
      store.upsertPrice({ asset, at, trust, price: '2' }, { replace: true })
    source.addTrade.run(id(5), 5, 1, start, 1_000_000)
  })
  return { source, store, coverage, clock, advance: ms => { now += ms }, setRoster: next => { roster = next } }
}

// The released 0.1.43 selector, including its access to the segmented price and trade projections.
function legacySolo({ source, store, clock }) {
  const price = field => `(CASE WHEN pd.asset IS NULL THEN px.${field} ELSE pd.${field} END)`
  return store.reader.prepare(`WITH bounds AS (SELECT ? AS tradeFrom, ? AS priceFrom), candidates AS (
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
    LEFT JOIN price_buffer.price_deltas pd ON pd.asset=m.base
    CROSS JOIN bounds
    WHERE p.chain=? AND d.fromHint=0)
    SELECT * FROM candidates ORDER BY pinned DESC,
      max(coalesce(liquidity,0),coalesce(turnoverUsd,0)) * (1 + listed) DESC, listed DESC, pool LIMIT ?`)
    .all(clock() - DAY, clock() - MARKET_POLICY.maxPriceAge, source.chain.id, source.limits.tracked)
}

// The v0.1.46 state selector provided the in-memory reference for the trade plan.
function legacySplit({ source, store, coverage, clock }) {
  const rows = []
  const pools = store.reader.prepare(`WITH pinned AS MATERIALIZED (SELECT asset FROM watchlist UNION SELECT asset FROM portfolio)
    SELECT p.*,m.id,m.base,m.quote,d.fromHint,k.spacing,k.stable,
      (m.base IN pinned OR m.quote IN pinned) AS pinned,
      (coalesce(segment_asset_rank(a.id,a.rank),999999)<=50) AS topRanked
    FROM pools p JOIN markets m ON m.id='dex:'||p.chain||':'||p.pool JOIN engine_market_data d ON d.market=m.id
    LEFT JOIN assets a ON a.id=m.base LEFT JOIN engine_pool_parameters k USING(chain,pool)
    WHERE p.chain=?`)
  for (const row of pools.iterate(source.chain.id)) if (row.dex === 'factory' && row.kind === 'v2') rows.push(row)
  rows.sort(poolRelevance)
  const now = clock(), roster = coverage.members(), { focus } = coverage.engine.scheduler
  const pins = new Set(rows.filter(p => p.pinned || focus.market(p.id, now)).slice(0, POOL_PIN_LIMIT[store.profile]))
  const plan = roster.partition(rows, p => p.id, 4, p => pins.has(p))
  return trackedPools(plan, source.limits.tracked, Math.floor(now / HOUR), roster.own)
}

test('solo trades yield between bounded reads and retain the legacy ordering, limit and backlog', async t => {
  const f = fixture(t), { source, coverage, clock, store } = f
  const expected = legacySolo(f)
  assert.deepEqual(expected.slice(0, 7).map(p => p.pool), [7, 6, 5, 9, 2, 1, 3].map(pool))
  assert.equal(expected.find(p => p.pool === pool(5)).turnoverUsd, 4_000_000, 'includes pending trades')
  assert.equal(expected.find(p => p.pool === pool(3)).turnoverUsd, null, 'ignores stale prices')
  assert.equal(expected.find(p => p.pool === pool(4)).turnoverUsd, null, 'ignores red prices')
  assert.equal(expected.find(p => p.pool === pool(1)).turnoverUsd, 2, 'ignores older trades')

  const statement = source.tradePlan.soloPage
  const pages = []
  let yielded = false
  source.tradePlan.soloPage = { all(params) {
    if (pages.length) assert.equal(yielded, true)
    const rows = statement.all(params)
    pages.push(rows.length)
    return rows
  } }
  let tracked, group
  source.scan = async (_, filter) => { group = filter.address }
  source.lookback = async selected => { tracked = selected }
  const run = source.trades()
  await setImmediate()
  yielded = true
  await run
  assert.ok(pages.length > 1)
  assert.equal(pages.reduce((a, b) => a + b), 900, 'pages cover physical rows, including skipped hints')
  assert.deepEqual(tracked.map(p => p.pool), expected.map(p => p.pool))
  assert.deepEqual(group, expected.filter(p => p.dex === 'factory').slice(0, source.tradeChunk).map(p => p.pool))
  assert.equal(source.tradesBacklog, true)

  const scanned = store.writer.prepare('INSERT INTO engine_pool_scans VALUES (?,?,?,?)')
  for (const { pool } of expected) scanned.run('test', pool, 123, clock())
  await source.trades()
  assert.equal(source.tradesBacklog, false)
  assert.ok((await coverage.trades(source)).every(p => p.scanned === 123 && p.polled === clock()))
  store.writer.prepare('UPDATE pools SET liquidity=? WHERE chain=? AND pool=?').run(8_000_000, 'test', pool(10))
  assert.ok(!(await coverage.trades(source)).some(p => p.pool === pool(10)), 'ranking stays stable until the refresh')
  assert.equal(pages.reduce((a, b) => a + b), 900, 'cache hits read fresh cursors without reranking')
  f.advance(5 * 60_000)
  const refreshed = (await coverage.trades(source)).map(p => p.pool)
  assert.ok(refreshed.includes(pool(10)), 'refresh picks up the new liquidity')
  assert.deepEqual(refreshed, legacySolo(f).map(p => p.pool))
  assert.equal(pages.reduce((a, b) => a + b), 1800)
})

test('trade sets match legacy split assignment across pages, hours and the split threshold', async t => {
  const f = fixture(t), { coverage, source, setRoster, advance } = f
  const split = n => new ReporterSlice(key(1), Array.from({ length: n - 1 }, (_, i) => key(i + 2)))
  for (const size of [4, 7, 3, 4]) {
    setRoster(split(size))
    for (let hour = 0; hour < 2; hour++) {
      const expected = size > 3 ? legacySplit(f).map(p => p.id) : legacySolo(f).map(p => 'dex:test:' + p.pool)
      assert.deepEqual((await coverage.trades(source)).map(p => 'dex:test:' + p.pool), expected)
      advance(HOUR)
    }
  }
})

test('trade selection timing on 120,000 pools', { skip: process.env.GATOR_TRADES_BENCH !== '1' }, async t => {
  const f = fixture(t, { count: 120_000, bases: 4000, busyTrades: 120_000, profile: 'large' })

  async function measure() {
    let done = false, longest = 0
    const begin = performance.now()
    const timing = (async () => {
      let last = begin
      do {
        await setImmediate()
        const now = performance.now()
        longest = Math.max(longest, now - last)
        last = now
      } while (!done)
    })()
    let rows
    try { rows = await f.coverage.trades(f.source) }
    finally { done = true; await timing }
    return { rows, wallMs: performance.now() - begin, longestMs: longest }
  }
  const solo = await measure()
  const warm = await measure()
  const roster = new ReporterSlice(key(1), Array.from({ length: 6 }, (_, i) => key(i + 2)))
  f.setRoster(roster)
  const split = await measure()
  assert.equal(split.rows.length, f.source.limits.tracked)
  for (const [label, { wallMs, longestMs }] of Object.entries({ solo, warm, split })) {
    t.diagnostic(label + ' wall ' + wallMs.toFixed(1) + ' ms, longest event-loop gap ' + longestMs.toFixed(1) + ' ms')
    assert.ok(longestMs < 100, label + ' longest gap was ' + longestMs.toFixed(1) + ' ms')
  }
  const before = performance.now()
  const expected = legacySolo(f)
  const legacyMs = performance.now() - before
  assert.deepEqual(solo.rows.map(p => p.pool), expected.map(p => p.pool))
  t.diagnostic('legacy solo synchronous selection ' + legacyMs.toFixed(1) + ' ms')
  const splitBefore = performance.now()
  const legacyTracked = legacySplit(f)
  const legacySplitMs = performance.now() - splitBefore
  assert.deepEqual(split.rows.map(p => p.pool), legacyTracked.map(p => p.pool))
  t.diagnostic('legacy split synchronous selection ' + legacySplitMs.toFixed(1) + ' ms')
})
