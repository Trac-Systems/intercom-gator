import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Run with the baseline checkout and then the working checkout for a comparison.
// Usage: node scripts/bench-rebuild.mjs [checkout] [warm rebuilds]
const root = pathToFileURL(resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url))) + '/')
const runs = Number(process.argv[3] ?? 6)
if (!Number.isSafeInteger(runs) || runs < 1) throw new RangeError('Expected a positive number of warm rebuilds')
const load = path => import(new URL(path, root))
const [{ openStore }, { Registry }, { MarketBook }, { migrations }] = await Promise.all([
  load('packages/store/src/index.js'), load('packages/engine/src/registry/index.js'),
  load('packages/engine/src/aggregate/book.js'), load('packages/engine/src/schema.js'),
])

const start = 1_790_000_040_000, day = 86_400_000
const weekBucket = Math.floor((start - 7 * day) / 3_600_000) * 3_600_000
let now = start
const clock = () => now
const ownKey = 'a'.repeat(64)
const store = openStore({ file: ':memory:', migrations, segmented: true, clock })
try {
  const { writer } = store
  store.transaction(() => {
    writer.exec(`
      CREATE TEMP TABLE bench_assets AS
        WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<277999)
        SELECT i, 'test:'||printf('0x%040x',i) AS id FROM n;
      CREATE TEMP TABLE bench_pools AS
        WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<399999)
        SELECT i, printf('0x%040x',i) AS id, 'test:'||printf('0x%040x',i%278000) AS base,
          CASE WHEN i%4=0 THEN 'fiat:USD'
            WHEN i%4=1 THEN 'test:'||printf('0x%040x',1)
            ELSE 'test:'||printf('0x%040x',(i*17+2)%278000) END AS quote FROM n;
      INSERT INTO assets(id,chain,address,name,symbol)
        SELECT id,'test',substr(id,6),'Asset '||i,'A'||i FROM bench_assets;
      INSERT INTO prices(asset,price,at,trust,agents,exchanges,trending,volume24h,change7d)
        SELECT id,'1',${start - 2 * day},'red',0,0,0,0,CASE WHEN i%107=0 THEN 25 END
        FROM bench_assets WHERE i>=2000;
      INSERT INTO prices(asset,price,at,trust,agents,exchanges,trending,volume24h)
        SELECT id,'1',${start - 60_000},'green',1,1,1,100 FROM bench_assets WHERE i<2000;
      INSERT INTO store_market_list(asset,firstSeen,lastObserved,visibility,staleSince)
        SELECT asset,at,at,CASE WHEN trust='red' THEN 'stale' ELSE 'live' END,
          CASE WHEN trust='red' THEN at+3600000 END FROM prices;
      INSERT INTO candles(asset,tf,ts,open,high,low,close,samples,firstTs,firstId,lastTs,lastId)
        SELECT id,'1h',${weekBucket},'0.8','0.8','0.8','0.8',1,${weekBucket},0,${weekBucket},0
        FROM bench_assets WHERE i>=2000 AND i%107=0;
      INSERT INTO pools(chain,pool,dex,token0,token1,firstSeen,liquidity)
        SELECT 'test',id,'swap',substr(base,6),quote,${start - 2 * day},
          CASE WHEN i%29=0 THEN 5000 ELSE 50000 END FROM bench_pools;
      INSERT INTO markets(id,kind,chain,exchange,base,quote)
        SELECT 'dex:test:'||id,'dex','test','swap',base,quote FROM bench_pools;
      DROP TABLE bench_pools;
      DROP TABLE bench_assets;
    `)
  })

  const liveIds = Array.from({ length: 2000 }, (_, i) => 'test:0x' + i.toString(16).padStart(40, '0'))
  const assets = liveIds.map((id, i) => ({
    id, chain: 'test', address: id.slice(5), symbol: 'A' + i, name: 'Asset ' + i,
  }))
  const registry = new Registry(store, { assets, chains: [], exchanges: [{ id: 'spot' }] })
  const book = new MarketBook({ store, registry, ownKey, clock })
  const wireMarkets = liveIds.map((id, i) => {
    if (i % 4 === 0) return 'dex:' + id
    return registry.cex('spot', 'A' + i, 'USD').id
  })

  let lookups = 0
  const history = book.history
  book.history = args => { lookups++; return history(args) }
  console.log('rebuild\tbusy ms\tlongest slice ms\thistory lookups')
  const warm = []
  const live = createHash('sha256')
  for (let run = 0; run <= runs; run++) {
    now = start + run * 12_000
    // The local venue polls update one eighth of the book on a typical turn.
    const quotes = wireMarkets.flatMap((id, i) => run === 0 || i % 8 === run % 8
      ? [[id, String(1 + run / 1000), '100', null, null, null, now]] : [])
    for (let i = 0; i < quotes.length; i += 100) book.ingest(ownKey, quotes.slice(i, i + 100), true)
    lookups = 0
    const steps = book.rebuildSteps(now, true)
    let busy = 0, longest = 0
    for (;;) {
      const start = performance.now()
      const { done } = steps.next()
      const ms = performance.now() - start
      busy += ms
      longest = Math.max(longest, ms)
      if (done) break
      await setImmediate()
    }
    if (book.snapshots.size !== 278_000 || book.marketPrices.size !== 2000)
      throw new Error(`Unexpected fixture coverage: ${book.snapshots.size} prices, ${book.marketPrices.size} markets`)
    for (const id of liveIds) {
      const snapshot = book.snapshots.get(id)
      if (snapshot.why.stale) throw new Error('Configured live asset fell back to its persisted row: ' + id)
      live.update(JSON.stringify([snapshot, registry.assets.get(id).rank]))
    }
    const row = [busy, longest, lookups]
    console.log([`#${run} ${run ? 'warm' : 'cold'}`, busy.toFixed(1), longest.toFixed(1), lookups].join('\t'))
    if (run) warm.push(row)
  }
  if (warm.length) console.log([
    'warm mean / max / mean',
    warm.reduce((sum, [ms]) => sum + ms, 0) / warm.length,
    Math.max(...warm.map(([, ms]) => ms)),
    warm.reduce((sum, [, , lookups]) => sum + lookups, 0) / warm.length,
  ].map(n => typeof n === 'number' ? n.toFixed(1) : n).join('\t'))
  console.log('live snapshot digest\t' + live.digest('hex'))
  book.stop()
} finally {
  store.close()
}
