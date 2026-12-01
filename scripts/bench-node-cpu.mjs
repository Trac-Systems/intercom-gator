import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Run the same fixture against two revisions. No transport or upstream reads.
// Usage: node scripts/bench-node-cpu.mjs [checkout] [book|evidence|all]
const root = pathToFileURL(resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url))) + '/')
const workload = process.argv[3] ?? 'all'
const load = path => import(new URL(path, root))
const [{ openStore }, { Registry }, { MarketBook }, { migrations }, { CandleHistory }, { dexEvidence },
  { registerSupplyJobs }, { Scheduler }, { Queries }] = await Promise.all([
  load('packages/store/src/index.js'), load('packages/engine/src/registry/index.js'),
  load('packages/engine/src/aggregate/book.js'), load('packages/engine/src/schema.js'),
  load('packages/engine/src/candles/index.js'), load('packages/engine/src/sources/venue-contracts/evidence.js'),
  load('packages/engine/src/sources/supply.js'), load('packages/engine/src/scheduler/index.js'),
  load('packages/engine/src/aggregate/queries.js'),
])

const start = 1_790_000_040_000, hour = 3_600_000, day = 24 * hour
const ownKey = 'a'.repeat(64)
let now = start
const clock = () => now
const id = i => 'test:0x' + i.toString(16).padStart(40, '0')
const hash = createHash('sha256')
function timed(label, n, run, digest = value => value, before = () => {}) {
  const elapsed = []
  for (let i = 0; i < n; i++) {
    before(i)
    const started = performance.now()
    const result = run(i)
    elapsed.push(performance.now() - started)
    hash.update(JSON.stringify(digest(result) ?? null))
  }
  const total = elapsed.reduce((n, ms) => n + ms, 0)
  const percentile = p => elapsed.slice().sort((a, b) => a - b)[Math.ceil(elapsed.length * p) - 1]
  console.log([label, n, total / n, percentile(0.95), Math.max(...elapsed)]
    .map(x => typeof x === 'number' ? x.toFixed(3) : x).join('\t'))
}

function marketFixture(store) {
  store.writer.exec(`
    CREATE TEMP TABLE bench_assets AS
      WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<277999)
      SELECT i, 'test:'||printf('0x%040x',i) AS id FROM n;
    CREATE TEMP TABLE bench_pools AS
      WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<399999)
      SELECT i, printf('0x%040x',i) AS pool, 'test:'||printf('0x%040x',i%278000) AS base,
        CASE WHEN i%4=0 THEN 'fiat:USD'
          WHEN i%4=1 THEN 'test:'||printf('0x%040x',1)
          ELSE 'test:'||printf('0x%040x',(i*17+2)%278000) END AS quote FROM n;
    INSERT INTO assets(id,chain,address,name,symbol,category)
      SELECT id,'test',substr(id,6),'Asset '||i,'A'||i,CASE WHEN i%3=0 THEN 'Fixture' END FROM bench_assets;
    INSERT INTO prices(asset,price,at,trust,agents,exchanges,trending,volume24h,change24h)
      SELECT id,'1',CASE WHEN i<2000 THEN ${start - 60_000} ELSE ${start - 2 * day} END,
        CASE WHEN i<2000 THEN 'green' ELSE 'red' END,1,1,1,CASE WHEN i<2000 THEN i*100 END,1 FROM bench_assets;
    INSERT INTO store_market_list(asset,firstSeen,lastObserved,visibility,staleSince)
      SELECT asset,at,at,CASE WHEN trust='red' THEN 'stale' ELSE 'live' END,
        CASE WHEN trust='red' THEN at+${hour} END FROM prices;
    INSERT INTO pools(chain,pool,dex,token0,token1,firstSeen,liquidity)
      SELECT 'test',pool,'swap',substr(base,6),quote,${start - 2 * day},
        CASE WHEN i%29=0 THEN 5000 ELSE 50000 END FROM bench_pools;
    INSERT INTO markets(id,kind,chain,exchange,base,quote)
      SELECT 'dex:test:'||pool,'dex','test','swap',base,quote FROM bench_pools;
    DROP TABLE bench_pools;
    DROP TABLE bench_assets;
  `)
}

function benchBook() {
  const store = openStore({ file: ':memory:', migrations, segmented: true, clock })
  try {
    store.transaction(() => marketFixture(store))
    const liveIds = Array.from({ length: 2000 }, (_, i) => id(i))
    const assets = liveIds.map((asset, i) => ({ id: asset, chain: 'test', address: asset.slice(5),
      symbol: 'A' + i, name: 'Asset ' + i }))
    const registry = new Registry(store, { assets, chains: [], exchanges: [{ id: 'spot' }] })
    const book = new MarketBook({ store, registry, ownKey, clock, maxStaleMs: Infinity })
    const pairs = assets.map(({ symbol }) => registry.cex('spot', symbol, 'USD').id)
    registry.venues.get('spot').candles = { intervals: { '1h': '60' } }
    registry.chains.set('test', { id: 'test', family: 'evm', endpoints: [{}] })
    for (let i = 0; i < pairs.length; i += 100)
      book.ingest(ownKey, pairs.slice(i, i + 100).map(wire => [wire, '1', '100', null, null, null, now]), true)
    book.rebuildNow(now)
    assert.equal(book.snapshots.size, 278_000)
    assert.equal(book.marketPrices.size, 2_000)

    const scheduler = new Scheduler({ clock, random: () => 0.5, coverage: () => 0, scoreTtl: 5_000,
      backgroundJobs: ['supply:tokens', 'cex:spot'] })
    const groupIds = [...liveIds.slice(10, 20), ...Array.from({ length: 200 }, (_, i) => id(6000 + i))]
    const tokens = groupIds.map((asset, i) => ({ id: asset, coin: 'fixture-' + Math.floor(i / 2), coinSupply: 'issuance' }))
    const bundle = { apis: [], tokens: { tokens }, chains: [] }
    const engine = { book, registry, clock, store, scheduler, bundle, catalog: bundle,
      registerJob: job => scheduler.add(job), budget: { used: 0, limit: 900 },
      transport: { publicKey: ownKey, peerCount: () => 0 } }
    scheduler.add({ id: 'cex:spot', markets: () => registry.jobsForExchange('spot'), run() {} })
    const history = new CandleHistory({ registry, store, clock })
    registerSupplyJobs(engine)
    const queries = new Queries(engine)

    // Warm resident pages before measuring both indexed and full scans.
    timed('market counts first read', 1, () => store.marketCounts())
    timed('market counts', 12, i => store.marketCounts({ now: now + i * 1000 }))
    timed('visible market rows', 12, () => store.listMarkets({ limit: 10_000 }), rows => rows.map(r => [r.id, r.visibility]))
    timed('collapsed market rows and counters', 12, i => queries.collapsedList({ tab: 'all', sort: 'rank', order: 'asc', now: now + i * 1000 }),
      result => [result.rows.map(r => r.sortBy.id), result.hidden])
    const wanted = Array.from({ length: 2000 }, (_, i) => id(2500 + i))
    const pagedDepths = () => {
      const steps = book.poolAdmissionDepths?.(wanted) ?? book.poolDepthPages(wanted, 10_000)
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return [...step.value]
    }
    timed('pool admission cold', 1, pagedDepths)
    timed('pool admission warm', 25, pagedDepths)
    const ambiguous = [id(1), id(13), id(667), id(7865), id(198_421), id(266_789)]
    timed('venue depth for ambiguous labels', 8, () => {
      const { depths } = dexEvidence(engine)
      return ambiguous.map(asset => depths.get(asset))
    })
    timed('venue depth for sparse labels', 8, () => {
      const { depths } = dexEvidence(engine)
      return ambiguous.slice(1).map(asset => depths.get(asset))
    })
    timed('candle candidates', 30, i => history.candidates(liveIds[i], '1h').map(m => m.id))
    const network = () => queries.network().coverage
    timed('network coverage cold', 1, network)
    timed('network coverage refresh', 15, () => { now += 15_000; return network() })
    timed('supply scheduler cold', 1, () => scheduler.choose()?.id)
    timed('supply scheduler refresh', 80, () => {
      now += 1_001
      return scheduler.choose()?.id
    }, undefined, i => { if (i % 12 === 11) book.snapshots = new Map(book.snapshots) })
    timed('price projection batch (2000 rows)', 20, i => store.upsertPrices(liveIds.map(asset => ({
      asset, price: '1.23', at: now + i, change24h: i / 37, volume24h: 50_000, visibility: 'live', trust: 'green',
    }))))
    book.stop()
  } finally { store.close() }
}

function benchEvidence() {
  now = start
  const markets = Array.from({ length: 2000 }, (_, i) => 'cex:fixture:a' + i + '-usd')
  const store = openStore({ file: ':memory:', segmented: true, maxLatestPairs: 2200, clock })
  try {
    store.transaction(() => {
      for (const market of markets) store.upsertMarket({ id: market, kind: 'cex', base: 'test:base', quote: 'fiat:USD' })
    })
    const observations = (i, reporter = ownKey) => markets.map((market, j) => ({ market,
      reporter: typeof reporter === 'function' ? reporter(j) : reporter, srcTs: now, price: String(1 + i / 1000) }))
    const insert = rows => store.insertObservations(rows)
    insert(observations(0, 'old-reporter'))
    store.flushObservations()
    for (let i = 0; i < 60; i++) {
      now += 5000
      insert(observations(i))
      store.flushObservations()
    }
    const seal = count => { store.flushObservations(); return count }
    timed('capped evidence ingest (2000 resident rows)', 20, i => {
      now += 5000
      return insert(observations(i + 70))
    }, seal)
    timed('capped evidence ingest (2000 rows, 95% resident)', 20, i => {
      now += 5000
      return insert(observations(i + 90, j => j % 20 === i % 20 ? 'rotating-reporter-' + i : ownKey))
    }, seal)
    timed('capped evidence ingest (2000 rows, revisiting evictions)', 20, i => {
      now += 5000
      return insert(observations(i + 110, j => j % 20 === i % 20 ? 'rotating-reporter-' + i : ownKey))
    }, seal)
    const ends = markets.slice(0, 40).map(market => store.nearestObservation(market, ownKey, now - 10_000, 0))
    hash.update(JSON.stringify(ends))
  } finally { store.close() }
}

console.log('workload\titerations\tmean ms\tp95 ms\tmax ms')
if (workload === 'all' || workload === 'book') benchBook()
if (workload === 'all' || workload === 'evidence') benchEvidence()
console.log('result digest\t' + hash.digest('hex'))
