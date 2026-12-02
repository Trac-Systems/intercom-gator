import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { MarketBook } from '../src/aggregate/book.js'
import { Registry } from '../src/registry/index.js'
import { migrations } from '../src/schema.js'
import { openStore } from './store-fixture.js'

const start = 1_790_000_040_000
const hour = 3_600_000, day = 24 * hour
const ownKey = 'a'.repeat(64)
const asset = 'eth:native'

function fixture(t, segmented = true) {
  let now = start
  const clock = () => now
  const store = openStore({ file: ':memory:', migrations, segmented, clock })
  const registry = new Registry(store, {
    assets: [{ id: asset, symbol: 'ETH', name: 'Ethereum', supply: 10 }],
    chains: [],
    exchanges: [{ id: 'spot' }],
  })
  const market = registry.cex('spot', 'ETH', 'USD').id
  const book = new MarketBook({ store, registry, ownKey, clock })
  t.after(() => { book.stop(); store.close() })
  return {
    store, registry, market, book, clock,
    advance: ms => { now += ms },
    stale() {
      store.upsertPrice({
        asset, price: '12', at: start - 2 * day, marketCap: 120, trust: 'red', agents: 0, exchanges: 0,
        visibility: 'stale', staleSince: start - 2 * day + hour, trending: 0, change24h: 50,
      })
    },
    quote() { book.ingest(ownKey, [[market, '24', '10', null, null, null, now]], true) },
  }
}

async function sliced(book, check = () => {}) {
  book.sliceMs = 0
  book.rebuildSliced()
  while (book.rebuilding) {
    check()
    await setImmediate()
  }
  if (book.rebuildError) throw book.rebuildError
  check()
  return book.snapshots
}

test('a persisted-only red row keeps its snapshot and refreshes its candle changes on its own cadence', async t => {
  const { book, store, clock, advance, stale } = fixture(t)
  stale()
  const lookups = []
  const lookup = book.history
  book.history = args => { lookups.push(args); return lookup(args) }

  const first = book.rebuildNow(clock()).get(asset)
  assert.deepEqual([first.price, first.visibility, first.trust, first.why.stale, first.staleSince, first.change24h],
    [12, 'stale', 'red', true, start - 2 * day + hour, 50])
  assert.equal(first.why.ageMs, 2 * day)
  assert.equal(lookups.length, 0)
  advance(10_000)
  const next = await sliced(book, () => {
    if (book.rebuilding && book.refreshed === start) assert.equal(first.why.ageMs, 2 * day)
  })
  assert.equal(next.get(asset), first)
  assert.equal(first.why.ageMs, 2 * day + 10_000)
  assert.equal(lookups.length, 0)

  advance(8 * 60_000)
  store.recordPrices([{ asset, price: '4', at: clock() - day }])
  const refreshed = book.rebuildNow(clock()).get(asset)
  assert.deepEqual([refreshed.change1h, refreshed.change24h, refreshed.change7d], [null, 200, null])
  assert.equal(refreshed.staleSince, first.staleSince)
  assert.equal(store.getPrice(asset).change24h, 200)
  assert.equal(lookups.length, 3)
})

test('a stale row becomes live at publication, together with the stored price, median and rank', async t => {
  const { book, store, registry, market, clock, advance, stale, quote } = fixture(t)
  stale()
  const previous = book.rebuildNow(clock())
  advance(2000)
  store.recordPrices([{ asset, price: '12', at: clock() - hour }])
  quote()
  let oldReads = 0
  const next = await sliced(book, () => {
    if (book.snapshots === previous) {
      oldReads++
      assert.equal(book.marketPrices.has(market), false)
      assert.equal(registry.assets.get(asset).rank, null)
      assert.equal(store.getPrice(asset).price, '12')
    } else {
      assert.equal(book.marketPrices.get(market).price, 24)
      assert.equal(registry.assets.get(asset).rank, 1)
      assert.equal(store.getPrice(asset).price, '24')
      assert.equal(store.getAsset(asset).visibility, 'live')
    }
    assert.equal(previous.get(asset).visibility, 'stale')
  })
  assert.ok(oldReads > 0)
  assert.deepEqual([next.get(asset).price, next.get(asset).visibility, next.get(asset).staleSince,
    next.get(asset).why.stale, next.get(asset).change1h], [24, 'live', null, false, 100])
  assert.equal(store.candles({ asset, tf: '1m' }).at(-1).close, '24')
})

test('the fallback follows an independent cap clear, SQL update and price removal', t => {
  const { book, store, clock, stale } = fixture(t)
  stale()
  assert.equal(book.rebuildNow(clock()).get(asset).marketCap, 120)
  store.clearPriceMarketCap(asset)
  assert.equal(book.rebuildNow(clock()).get(asset).marketCap, null)
  store.removePrice(asset)
  assert.equal(book.rebuildNow(clock()).has(asset), false)

  // Use another asset so there is no staged tombstone shadowing its SQL row.
  const raw = 'test:raw'
  store.upsertAsset({ id: raw, chain: 'test', address: 'raw', symbol: 'RAW', name: 'Raw' })
  store.writer.prepare("INSERT INTO prices(asset,price,at,trust) VALUES (?, '3', ?, 'red')").run(raw, start - day)
  assert.equal(book.rebuildNow(clock()).get(raw).price, 3)
  // An old table can have an unprojected row to update even while other assets are staged.
  const legacy = 'test:legacy'
  store.upsertAsset({ id: legacy, chain: 'test', address: 'legacy', symbol: 'LEGACY', name: 'Legacy' })
  store.writer.prepare(`INSERT INTO prices(asset,price,at,trust,agents,exchanges,trending)
    VALUES (?, '3', ?, 'red', 0, 0, 0)`).run(legacy, start - day)
  store.writer.prepare(`INSERT INTO store_market_list(asset,firstSeen,lastObserved,visibility,staleSince)
    VALUES (?, ?, ?, 'stale', ?) ON CONFLICT(asset) DO UPDATE SET visibility='stale',staleSince=excluded.staleSince`)
    .run(legacy, start - day, start - day, start - day + hour)
  assert.equal(book.rebuildNow(clock()).get(legacy).price, 3)
  store.writer.prepare("UPDATE prices SET price='4' WHERE asset=?").run(legacy)
  assert.equal(book.rebuildNow(clock()).get(legacy).price, 4)
})

test('a concurrent cap clear reaches the published fallback alongside its refreshed change figures', async t => {
  const { book, store, clock, advance, stale } = fixture(t)
  stale()
  const previous = book.rebuildNow(clock())
  advance(8 * 60_000)
  store.recordPrices([{ asset, price: '4', at: clock() - day }])
  let cleared = false
  const next = await sliced(book, () => {
    if (!cleared && book.snapshots === previous && book.persistedPrices.rows.get(asset).snapshot.change24h === 200) {
      store.clearPriceMarketCap(asset)
      cleared = true
    }
  })
  assert.ok(cleared)
  assert.equal(previous.get(asset).marketCap, 120)
  assert.deepEqual([next.get(asset).marketCap, next.get(asset).change24h], [null, 200])
  assert.deepEqual([store.getPrice(asset).marketCap, store.getPrice(asset).change24h], [null, 200])
})

test('external commits reuse unchanged fallback snapshots and retire deleted rows', t => {
  const { book, store, clock, advance, stale } = fixture(t, false)
  stale()
  const otherAsset = 'test:unrelated'
  store.upsertAsset({ id: otherAsset, chain: 'test', address: 'unrelated', symbol: 'OTHER', name: 'Other' })
  store.upsertPrice({ asset: otherAsset, price: '1', at: start - day, trust: 'red', visibility: 'stale',
    agents: 0, exchanges: 0, trending: 0, staleSince: start - day + hour })
  const first = book.rebuildNow(clock())
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const other = new DatabaseSync(store.file)
  try {
    other.prepare('UPDATE assets SET views=views+1 WHERE id=?').run(asset)
    other.prepare('DELETE FROM prices WHERE asset=?').run(otherAsset)
  } finally { other.close() }
  advance(1000)
  const second = book.rebuildNow(clock())
  assert.equal(second.get(asset), first.get(asset))
  assert.equal(second.has(otherAsset), false)
  assert.equal(first.has(otherAsset), true)
})

test('pool depth pages match the full join on both sides, across page boundaries', t => {
  const { book, store } = fixture(t, false)
  store.writer.exec(`
    CREATE TEMP TABLE test_pools AS
      WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<1200)
      SELECT i, 'pool:'||i AS pool FROM n;
    INSERT INTO pools(chain,pool,dex,token0,token1,firstSeen,liquidity)
      SELECT 'eth',pool,'swap','base','quote',1,CASE WHEN i%7<>0 THEN 100+i END FROM test_pools;
    INSERT INTO markets(id,kind,chain,base,quote)
      SELECT 'dex:eth:'||pool,'dex','eth','test:'||(i%2),'test:'||(2+i%2) FROM test_pools;
    DROP TABLE test_pools;
  `)
  const wanted = new Map(Array.from({ length: 5 }, (_, i) => ['test:' + i, {}]))
  const full = new Map()
  for (const { base, quote, liquidity } of book.poolDepths.iterate()) {
    for (const id of [base, quote]) if (wanted.has(id)) full.set(id, Math.max(full.get(id) ?? 0, liquidity))
  }
  const pages = book.poolDepthPages(wanted.keys())
  let result, count = 0
  do { result = pages.next(); count++ } while (!result.done)
  assert.ok(count > wanted.size * 2)
  assert.deepEqual(result.value, full)
  for (const id of wanted.keys()) assert.equal(book.poolDepthForAsset(id), full.get(id))
})

test('cached pool admission distinguishes missing and thin depths and invalidates after rebinds and rollback', t => {
  const { book, store } = fixture(t)
  const pools = { chain: 'eth', pool: 'one', dex: 'swap', token0: 'a', token1: 'b', firstSeen: start }
  const market = { id: 'dex:eth:one', kind: 'dex', base: 'test:a', quote: 'test:b' }
  store.upsertMarket(market)
  const depths = () => {
    const steps = book.poolAdmissionDepths(['test:a', 'test:b', 'test:c'])
    for (let step = steps.next(); ; step = steps.next()) if (step.done) return [...step.value]
  }
  assert.deepEqual(depths(), [])
  store.upsertPool({ ...pools, liquidity: 99 })
  assert.deepEqual(depths(), [['test:a', 99], ['test:b', 99]])
  store.rebindMarketPair(market.id, 'test:c', 'test:b')
  assert.deepEqual(depths(), [['test:b', 99], ['test:c', 99]])
  assert.throws(() => store.transaction(() => {
    store.upsertPool({ ...pools, liquidity: 50_000 })
    assert.deepEqual(depths(), [['test:b', 50_000], ['test:c', 50_000]])
    throw new Error('rollback')
  }), /rollback/)
  assert.deepEqual(depths(), [['test:b', 99], ['test:c', 99]])
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const other = new DatabaseSync(store.file)
  try { other.exec("UPDATE pools SET liquidity=12000 WHERE chain='eth' AND pool='one'") }
  finally { other.close() }
  assert.deepEqual(depths(), [['test:b', 12_000], ['test:c', 12_000]])
  store.writer.exec("DELETE FROM pools WHERE chain='eth' AND pool='one'")
  assert.deepEqual(depths(), [])
})

test('pool admission keeps a read when other assets change during it and drops it when the same asset changes', t => {
  const { book, store } = fixture(t)
  const pool = (name, token0, token1, liquidity) =>
    ({ chain: 'eth', pool: name, dex: 'swap', token0, token1, firstSeen: start, liquidity })
  store.upsertMarket({ id: 'dex:eth:one', kind: 'dex', base: 'test:a', quote: 'test:b' })
  store.upsertMarket({ id: 'dex:eth:two', kind: 'dex', base: 'test:c', quote: 'test:d' })
  store.upsertPool(pool('one', 'a', 'b', 99))
  store.upsertPool(pool('two', 'c', 'd', 99))
  let reads = 0
  const read = (assets, during) => {
    const original = book.poolDepth.bind(book)
    book.poolDepth = function* (asset, enough) {
      reads++
      const depth = yield* original(asset, enough)
      during?.(asset)
      return depth
    }
    try {
      const steps = book.poolAdmissionDepths(assets)
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return [...step.value]
    } finally { book.poolDepth = original }
  }
  // The live node writes pools and markets all the time. A new market for an unrelated asset during the read
  // must not discard it.
  let n = 0
  assert.deepEqual(read(['test:a'], () => store.upsertMarket({ id: 'dex:eth:x' + n++, kind: 'dex', base: 'test:x', quote: 'test:y' })),
    [['test:a', 99]])
  reads = 0
  assert.deepEqual(read(['test:a']), [['test:a', 99]])
  assert.equal(reads, 0, 'cached')
  // A write for the asset being read discards that read, so the next read sees the new depth.
  assert.deepEqual(read(['test:c'], asset => asset === 'test:c' && store.upsertPool(pool('two', 'c', 'd', 50_000))),
    [['test:c', 99]])
  reads = 0
  assert.deepEqual(read(['test:c']), [['test:c', 50_000]])
  assert.equal(reads, 1)
})

test('coverage candidates include newly covered markets and drop expired evidence', t => {
  const { book, registry, clock, advance, quote, market } = fixture(t)
  registry.cex('spot', 'OTHER', 'USD')
  const second = registry.cex('spot', 'THIRD', 'USD').id
  quote()
  assert.deepEqual([...book.coverageCandidates(clock())], [market])
  book.ingest(ownKey, [[second, '1', null, null, null, null, clock()]], true)
  assert.deepEqual(new Set(book.coverageCandidates(clock())), new Set([market, second]))
  assert.equal(book.coverage(second, hour), 1)
  book.halted.set(second, {})
  assert.equal(book.coverage(second, hour), 0)
  advance(hour + 1)
  assert.deepEqual([...book.coverageCandidates(clock())], [])
})

test('the large book uses fresh pool depth on the next rebuild', t => {
  const { book, store, registry, clock, advance } = fixture(t)
  const market = registry.register({ id: 'dex:eth:main', kind: 'dex', chain: 'eth', base: asset, quote: 'fiat:USD' })
  const pool = { chain: 'eth', pool: 'main', dex: 'swap', token0: 'ETH', token1: 'USD', firstSeen: start }
  store.upsertPool({ ...pool, liquidity: 1_000 })
  store.writer.exec(`
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<8191)
    INSERT INTO assets(id,chain,address,name,symbol) SELECT 'test:'||i,'test',i,'Asset '||i,'A'||i FROM n;
    INSERT INTO prices(asset,price,at,trust,agents,exchanges,trending)
      SELECT id,'1',${start - day},'red',0,0,0 FROM assets WHERE chain='test';
    INSERT INTO store_market_list(asset,firstSeen,lastObserved,visibility,staleSince)
      SELECT asset,at,at,'stale',at+${hour} FROM prices;
  `)
  book.poolDepthMap = () => { throw new Error('expected the large book pool path') }
  book.ingest(ownKey, [[market.id, '25', '10', null, null, null, clock()]], true)
  assert.equal(book.rebuildNow(clock()).get(asset).visibility, 'dust')
  advance(1000)
  store.upsertPool({ ...pool, liquidity: 10_000 })
  assert.equal(book.rebuildNow(clock()).get(asset).visibility, 'live')
})

test('synchronous and sliced rebuilds publish the same prices, ranks and candles', async t => {
  for (const segmented of [false, true]) {
    const sync = fixture(t, segmented), background = fixture(t, segmented)
    for (const node of [sync, background]) {
      node.stale()
      node.book.rebuildNow(node.clock())
      node.advance(30_000)
      node.store.recordPrices([{ asset, price: '8', at: node.clock() - hour }])
      node.quote()
    }
    const a = sync.book.rebuildNow(sync.clock())
    const b = await sliced(background.book)
    assert.deepEqual(b, a)
    assert.deepEqual(background.book.marketPrices, sync.book.marketPrices)
    assert.deepEqual(background.store.getPrice(asset), sync.store.getPrice(asset))
    assert.deepEqual(background.store.candles({ asset, tf: '1m' }), sync.store.candles({ asset, tf: '1m' }))
    assert.equal(background.registry.assets.get(asset).rank, sync.registry.assets.get(asset).rank)
  }
})

test('a split under review keeps its previous binding until the new book is published', async t => {
  const { book, registry, store, market, clock, quote } = fixture(t)
  quote()
  const previous = book.rebuildNow(clock())
  const split = {
    venue: 'spot', label: 'ETH', asset, price: 2, keptPrice: 24, at: start - 2 * day, checkedAt: start - 2 * day,
  }
  store.setSetting('engine-split/spot/ETH', split)
  registry.splits.set('spot:ETH', split)
  store.transaction(() => registry.rebindLabel('spot:ETH', 'unresolved:spot:ETH'))

  await sliced(book, () => {
    const before = book.snapshots === previous
    const base = before ? 'unresolved:spot:ETH' : asset
    assert.equal(registry.markets.get(market).base, base)
    assert.equal(store.getMarket(market).base, base)
    assert.equal(registry.splits.has('spot:ETH'), before)
    assert.equal(!!store.getSetting('engine-split/spot/ETH'), before)
  })
  assert.equal(book.marketPrices.get(market).base, asset)
})

test('a failed price publication leaves the previous book and permits a retry', t => {
  const { book, registry, store, clock, advance, stale, quote } = fixture(t)
  stale()
  const previous = book.rebuildNow(clock())
  advance(2000)
  quote()
  const setRank = store.setAssetRank
  store.setAssetRank = () => { throw new Error('test rank failure') }
  assert.throws(() => book.rebuildNow(clock()), /test rank failure/)
  assert.equal(book.snapshots, previous)
  assert.equal(store.getPrice(asset).price, '12')
  assert.equal(registry.assets.get(asset).rank, null)
  store.setAssetRank = setRank
  assert.equal(book.rebuildNow(clock()).get(asset).price, 24)
  assert.equal(store.getPrice(asset).price, '24')
})
