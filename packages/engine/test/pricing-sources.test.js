import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { MarketBook } from '../src/aggregate/book.js'
import { collisionReport, SPLIT_REVIEW_MS } from '../src/aggregate/collisions.js'
import { Registry } from '../src/registry/index.js'
import { migrations } from '../src/schema.js'
import { openStore } from './store-fixture.js'

const minute = 60_000, hour = 60 * minute, day = 24 * hour
const start = 1_798_000_000_000 - (1_798_000_000_000 % hour)
const ownKey = '1'.repeat(64)
const asset = (symbol, number) => ({
  id: 'ethereum:0x' + number.toString(16).padStart(40, '0'), symbol, name: symbol, rank: number,
})
const dollar = asset('DOLLAR', 1), meme = asset('MEME', 2), second = asset('SECOND', 3)
const legacy = asset('LEGACY', 4), rai = asset('INDEX', 5), weth = asset('WETH', 6)
const venues = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta']
const catalog = { assets: [dollar, meme, second, legacy, rai, weth],
  chains: [], exchanges: venues.map(id => ({
    id, symbolMap: { LEGACY: legacy.id, ...(id === 'beta' && { INDEX: rai.id }) },
  })) }

function fixture(t, segmented = false) {
  const node = { now: start }
  const dir = mkdtempSync(join(tmpdir(), 'gator-pricing-'))
  const file = join(dir, 'gator.db')
  const clock = () => node.now
  t.after(() => {
    try { node.book?.stop(); node.store?.close() } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  node.restart = () => {
    node.book?.stop()
    node.store?.close()
    node.store = openStore({ file, migrations, segmented, clock })
    node.registry = new Registry(node.store, structuredClone(catalog))
    node.book = new MarketBook({ store: node.store, registry: node.registry, ownKey, clock })
  }
  node.restart()
  node.read = (a) => node.book.rebuildNow(node.now).get(a.id)
  node.observe = (id, price, volume, at = node.now) =>
    node.book.ingest(ownKey, [[id, String(price), String(volume), null, null, null, at]], true)
  node.cex = (venue, a, price, { volume = 100_000, at, dayRatio, quote = 'USD' } = {}) => {
    const m = node.registry.cex(venue, a.symbol, quote)
    if (dayRatio != null) {
      const def = node.registry.venues.get(venue)
      def.lastTickers ??= new Map()
      def.lastTickers.set(m.id, { at: at ?? node.now, dayRatio })
    }
    node.observe(m.id, price, volume, at)
    return m.id
  }
  node.pool = (pool, a, quote, price, { volume = 0, depth = null, at } = {}) => {
    const chain = 'ethereum'
    const id = 'dex:' + chain + ':' + pool
    node.store.upsertPool({ chain, pool, dex: pool, token0: a.id, token1: quote.id, firstSeen: start, liquidity: depth })
    node.registry.register({ id, kind: 'dex', exchange: pool, chain, base: a.id, quote: quote.id })
    node.observe(id, price, volume, at)
    return id
  }
  return node
}

test('a pool cannot price the asset its quote depends on, directly or through another token', t => {
  const n = fixture(t)
  n.cex('alpha', dollar, 1)
  n.pool('meme-dollar', meme, dollar, 2, { volume: 100_000 })
  n.pool('second-meme', second, meme, 3, { volume: 100_000 })
  const circular = n.pool('dollar-meme', dollar, meme, 16.6, { volume: 100_000 })
  const indirect = n.pool('dollar-second', dollar, second, 14.5, { volume: 100_000 })
  const p = n.read(dollar)
  assert.equal(p.price, 1)
  assert.equal(p.why.pools, 0)
  assert.deepEqual(p.why.excludedPools, { [circular]: 'circular quote', [indirect]: 'circular quote' })
  assert.equal(n.book.snapshots.get(meme.id).price, 2)
  assert.equal(n.book.snapshots.get(second.id).price, 6)
  assert.deepEqual(n.store.candles({ asset: dollar.id, tf: '1m' }).map(b => b.high), ['1'])
})

test('an earlier independent quote cannot hide its dependence on a pool in the completed book', t => {
  const n = fixture(t)
  n.cex('alpha', dollar, 1)
  n.cex('beta', dollar, 1)
  n.cex('gamma', meme, 4, { volume: 1 })
  n.cex('delta', second, 12, { volume: 1 })
  n.pool('meme-dollar', meme, dollar, 3.8, { volume: 100_000 })
  n.pool('second-meme', second, meme, 3, { volume: 100_000 })
  const circular = n.pool('dollar-second', dollar, second, 1, { volume: 1 })
  const p = n.read(dollar)
  assert.equal(p.price, 1)
  assert.equal(p.why.excludedPools[circular], 'circular quote')
  assert.equal(n.book.snapshots.get(meme.id).price, 3.8)
  assert.equal(n.book.snapshots.get(second.id).why.pools, 1)
})

test('zero-turnover pools without depth stay out of an active price and a pool-only token can still price', t => {
  const n = fixture(t)
  n.cex('alpha', dollar, 1, { volume: 0 })
  n.cex('beta', dollar, 1, { volume: 0 })
  n.cex('gamma', weth, 2_000)
  const thin = n.pool('thin', dollar, weth, 33.2 / 2_000, { depth: 0.37 })
  const missing = n.pool('missing', dollar, weth, 86.9 / 2_000)
  n.pool('depth', dollar, weth, 1 / 2_000, { depth: 30_000 })
  n.pool('new-token', meme, weth, 0.001)
  const price = n.read(dollar)
  assert.equal(price.price, 1)
  assert.equal(price.why.pools, 1)
  assert.equal(price.why.exchanges, 2)
  assert.deepEqual(price.why.excludedPools, { [thin]: 'no volume or usable depth', [missing]: 'no volume or usable depth' })
  assert.equal(n.book.snapshots.get(meme.id).price, 2)
})

test('a pool reference without a quote path cannot serve as USD conversion for another pool', t => {
  const n = fixture(t)
  n.store.writer.prepare('INSERT INTO engine_references VALUES (?,?,?,?)').run(weth.id, 'dexscreener', 2_000, start)
  n.pool('meme-weth', meme, weth, 0.001, { volume: 100 })
  assert.equal(n.read(meme), undefined)
  assert.equal(n.book.snapshots.get(weth.id).price, 2_000)
  n.cex('alpha', weth, 2_000)
  assert.equal(n.read(meme).price, 2)
})

test('an exchange price is held stale through an outage and restart even with a trading pool', t => {
  const n = fixture(t)
  n.cex('alpha', dollar, 1)
  n.cex('beta', dollar, 1)
  n.cex('gamma', weth, 2_000)
  assert.equal(n.read(dollar).price, 1)
  n.now += 31 * minute
  n.cex('gamma', weth, 2_000)
  n.pool('trading', dollar, weth, 1.2216 / 2_000, { volume: 1e6, depth: 1e6 })
  for (const restart of [false, true]) {
    if (restart) n.restart()
    const held = n.read(dollar)
    assert.deepEqual([held.price, held.at, held.visibility, held.why.heldExchangePrice, held.change24h],
      [1, start, 'stale', true, null])
    assert.deepEqual(n.store.candles({ asset: dollar.id, tf: '1m' }).map(b => b.close), ['1'])
    assert.deepEqual(n.store.candles({ asset: dollar.id, tf: '1h' }).map(b => b.high), ['1'])
  }
  n.now += minute
  n.cex('alpha', dollar, 0.998)
  n.cex('beta', dollar, 1)
  n.pool('trading', dollar, weth, 0.999 / 2_000, { volume: 100, depth: 1e6 })
  assert.equal(n.read(dollar).visibility, 'live')
})

test('a quiet venue day stops a false 18% move and persistent disagreement clears existing candles', t => {
  const n = fixture(t)
  n.store.recordPrices([
    { asset: dollar.id, price: '1.0001', at: start - 7 * day },
    { asset: dollar.id, price: '1.2216', at: start - day },
    { asset: dollar.id, price: '86.9', at: start - 2 * hour },
    { asset: dollar.id, price: '0.41', at: start - hour },
    { asset: weth.id, price: '59733', at: start - day },
  ])
  const tick = () => {
    n.cex('alpha', dollar, 0.99924, { dayRatio: 0.9995 })
    n.cex('beta', dollar, 0.99924, { dayRatio: 0.9995 })
    n.cex('gamma', weth, 51808, { dayRatio: 51808 / 59733 })
  }
  tick()
  const before = n.read(dollar)
  assert.ok(Math.abs(before.change24h + 0.05) < 1e-8)
  assert.equal(before.change7d, null)
  assert.ok(n.book.snapshots.get(weth.id).change24h < -12)
  assert.ok(n.store.candles({ asset: dollar.id, tf: '1h' }).some(b => b.close === '1.2216'))
  n.now += 11 * minute
  tick()
  const after = n.read(dollar)
  assert.ok(Math.abs(after.change24h + 0.05) < 1e-8)
  assert.equal(after.change1h, null)
  assert.equal(after.change7d, null)
  for (const tf of ['1m', '1h', '1d']) {
    const bars = n.store.candles({ asset: dollar.id, tf })
    assert.deepEqual(bars.map(b => [b.open, b.high, b.low, b.close]), [['0.99924', '0.99924', '0.99924', '0.99924']])
  }
  assert.equal(n.read(dollar).change1h, null, 'the prior hour is gone from the in-memory history lookup too')
})

test('a renamed exchange ticker is quarantined immediately and detached only after fresh, repeated contract evidence', async t => {
  const n = fixture(t, true)
  const readPools = () => {
    n.cex('theta', weth, 2_000)
    n.pool('v2', legacy, weth, 0.992 / 2_000, { volume: 25_000, depth: 21_000 })
    n.pool('v3', legacy, weth, 0.995 / 2_000, { volume: 80_000, depth: 467_000 })
    n.pool('linked', meme, legacy, 10, { volume: 1_000 })
  }
  const readExchanges = (price = 0.1827) => {
    for (const venue of venues.slice(0, -1)) n.cex(venue, legacy, price, { volume: 1e6 })
    n.cex('alpha', second, 10, { quote: 'LEGACY' })
  }
  readPools()
  readExchanges()
  const first = n.read(legacy)
  assert.equal(first.price, 0.995)
  assert.equal(first.trust, 'yellow')
  assert.equal(first.why.sourceDisagreement, true)
  assert.equal(first.why.exchanges, 0)
  assert.equal(n.book.snapshots.get(meme.id).price, 9.95)
  assert.equal(n.book.snapshots.has(second.id), false)
  assert.equal(n.registry.cex('alpha', 'LEGACY', 'USD').base, legacy.id, 'one reading does not detach a ticker')
  n.now += 11 * minute
  readExchanges()
  n.read(legacy)
  assert.equal(n.registry.splits.size, 0, 'old pool readings cannot confirm a split')
  readPools()
  n.read(legacy)
  for (let i = 0; i < 11; i++) {
    n.now += 50_000
    readPools()
    readExchanges()
    n.read(legacy)
  }
  n.now += 50_000
  readPools()
  readExchanges()
  const before = n.book.snapshots
  n.book.sliceMs = 0
  n.book.rebuildSliced()
  while (n.book.rebuilding) {
    if (n.book.snapshots === before) {
      assert.equal(n.store.getMarket('cex:alpha:LEGACY-USD').base, legacy.id)
      assert.equal(n.store.getMarket('cex:alpha:SECOND-LEGACY').quote, legacy.id)
    }
    await setImmediate()
  }
  assert.equal(n.book.rebuildError, null)
  assert.equal(n.registry.splits.size, 7)
  assert.equal(n.registry.cex('alpha', 'LEGACY', 'USD').base, 'unresolved:alpha:LEGACY')
  assert.equal(n.store.getMarket('cex:alpha:SECOND-LEGACY').quote, 'unresolved:alpha:LEGACY')
  assert.equal(collisionReport(n)[0].detached.length, 7)
  n.restart()
  n.now += SPLIT_REVIEW_MS
  readExchanges()
  assert.equal(n.read(legacy)?.price === 0.1827, false, 'a due review without live pools keeps the ticker detached')
  assert.equal(n.registry.splits.size, 7)
  n.now += 1_000
  readPools()
  readExchanges(0.994)
  n.read(legacy)
  n.read(legacy)
  assert.equal(n.registry.splits.size, 0)
  assert.equal(n.store.getMarket('cex:alpha:SECOND-LEGACY').quote, legacy.id)
})

test('a stray XAUT-like exchange pair stays out of the price and spread without costing green', t => {
  const n = fixture(t)
  for (let i = 0; i < 2; i++) {
    n.cex('theta', weth, 2_000)
    for (const venue of venues.slice(0, -1)) n.cex(venue, legacy, 3739, { volume: 8e6 })
    for (const pool of ['v2', 'v3', 'v4', 'curve']) {
      n.pool(pool, legacy, weth, 3741 / 2_000, { volume: 100_000, depth: 100_000 })
    }
    const stray = n.cex('theta', legacy, 1030, { volume: 1.6 })
    const p = n.read(legacy)
    assert.equal(p.price, 3739)
    assert.equal(p.trust, 'green')
    assert.equal(p.why.exchanges, 7)
    assert.equal(p.why.sourceDisagreement, undefined)
    assert.ok(p.why.spreadPct < 0.1)
    assert.deepEqual(p.why.outliers, [stray])
    n.now += 11 * minute
  }
  assert.equal(n.registry.splits.size, 0)
})

test('a FRAX-like contract reference wins over the ticker while quiet pools age out', t => {
  const n = fixture(t)
  n.registry.assets.get(legacy.id).rank = 346
  n.now += 5 * hour
  const readExchanges = () => {
    n.cex('theta', weth, 2_000)
    for (const venue of venues.slice(0, -1)) n.cex(venue, legacy, 0.1815, { volume: 1e6 })
  }
  let reference = n.store.writer.prepare('INSERT OR REPLACE INTO engine_references VALUES (?,?,?,?)')
  n.pool('old-v3', legacy, weth, 0.992 / 2_000, { depth: 25_000, at: start })
  readExchanges()
  reference.run(legacy.id, 'dexscreener', 0.9938, n.now)
  assert.equal(n.read(legacy).price, 0.1815)
  reference.run(legacy.id, 'llama-prices', 0.9938, n.now - 94 * minute)
  let p = n.read(legacy)
  assert.equal(p.price, 0.9938)
  assert.equal(p.trust, 'yellow')
  assert.equal(p.why.fresh, false)
  assert.equal(p.why.sourceDisagreement, true)
  assert.equal(p.why.disagreementSpreadPct > 80, true)
  assert.equal(n.book.pendingContractSplits.size, 0)

  n.now += 1_000
  readExchanges()
  reference.run(legacy.id, 'llama-prices', 0.9938, n.now)
  assert.equal(n.read(legacy).why.fresh, true)
  for (let i = 0; i < 12; i++) {
    n.now += 50_000
    readExchanges()
    n.read(legacy)
  }
  assert.equal(n.registry.splits.size, 0, 'new ticker rows alone cannot confirm a split')
  reference.run(legacy.id, 'llama-prices', 0.994, n.now)
  assert.equal(n.read(legacy).price, 0.994)
  assert.equal(n.registry.splits.size, 7)
  assert.equal(n.registry.cex('alpha', 'LEGACY', 'USD').base, 'unresolved:alpha:LEGACY')
  n.restart()
  p = n.read(legacy)
  assert.equal(p.price, 0.994)
  assert.equal(p.why.sourceDisagreement, true)
  assert.equal(p.why.disagreementRecorded, true)
  assert.ok(p.why.disagreementSpreadPct > 80)

  n.now += SPLIT_REVIEW_MS
  for (const venue of venues.slice(0, -1)) n.cex(venue, legacy, 0.994)
  reference = n.store.writer.prepare('INSERT OR REPLACE INTO engine_references VALUES (?,?,?,?)')
  reference.run(legacy.id, 'llama-prices', 0.994, n.now)
  n.read(legacy)
  n.read(legacy)
  assert.equal(n.registry.splits.size, 0)
})

test('a wide-coverage contract keeps its ticker when an address reference disagrees with its pools', t => {
  const n = fixture(t)
  const reference = n.store.writer.prepare('INSERT OR REPLACE INTO engine_references VALUES (?,?,?,?)')
  for (const age of [94 * minute, 0]) {
    for (const venue of venues.slice(0, -1)) n.cex(venue, legacy, 3739)
    // One address provider on its own cannot override the exchanges of a major.
    reference.run(legacy.id, 'llama-prices', 1030, n.now - age)
    assert.equal(n.read(legacy).trust, 'green')
    n.cex('theta', weth, 2_000)
    n.pool('confirmed', legacy, weth, 3741 / 2_000, { depth: 30_000, volume: 60_000 })
    reference.run(legacy.id, 'jupiter', 1030, n.now - age)
    const p = n.read(legacy)
    assert.equal(p.price, 3739)
    assert.equal(p.trust, 'green')
    assert.equal(p.why.sourceDisagreement, undefined)
    assert.equal(n.registry.splits.size, 0)
    n.now += 11 * minute
  }
})

test('staggered RAI-like sources at $2.79 and $7.47 never publish the average or a green price', t => {
  const n = fixture(t)
  const readPools = () => {
    n.cex('alpha', weth, 2_000)
    n.pool('v2', rai, weth, 2.786 / 2_000, { volume: 10_000, depth: 186_000 })
    n.pool('v3', rai, weth, 2.794 / 2_000, { volume: 10_000, depth: 5_700 })
  }
  readPools()
  n.now += 40_000
  n.cex('beta', rai, 7.47, { volume: 20_000 })
  const p = n.read(rai)
  assert.ok(p.price >= 2.786 && p.price <= 2.794)
  assert.equal(p.trust, 'yellow')
  assert.equal(p.why.sourceDisagreement, true)
  assert.ok(p.why.alignedSpreadPct < 0.3)
  assert.ok(p.why.spreadPct < 0.3)
  assert.ok(Math.abs(p.why.disagreementSpreadPct - (7.47 - p.price) * 100 / p.price) < 1e-8)
  assert.equal(n.registry.mapped(n.registry.cex('beta', 'INDEX', 'USD')), true)
  for (let i = 0; i < 12; i++) {
    n.now += 50_000
    readPools()
    n.cex('beta', rai, 7.47, { volume: 20_000 })
    assert.equal(n.read(rai).trust, 'yellow')
  }
  assert.equal(n.registry.cex('beta', 'INDEX', 'USD').base, 'unresolved:beta:INDEX')
  n.restart()
  const after = n.read(rai)
  assert.equal(after.trust, 'yellow')
  assert.equal(after.why.disagreementRecorded, true)
  assert.ok(after.why.disagreementSpreadPct > 160)
})

test('an unresolved two-way split uses an actual quote with red trust and adds no candle', t => {
  const n = fixture(t)
  n.cex('alpha', rai, 2.79, { volume: 0 })
  n.now += 40_000
  n.cex('beta', rai, 7.47, { volume: 0 })
  const p = n.read(rai)
  assert.ok([2.79, 7.47].includes(p.price))
  assert.equal(p.trust, 'red')
  assert.equal(p.why.alignedSpreadPct, 0)
  assert.ok(p.why.spreadPct > 100)
  assert.equal(n.store.candles({ asset: rai.id, tf: '1m' }).length, 0)
})

test('staggered quiet pools show disagreement with yellow trust while trading pools can make it red', t => {
  const n = fixture(t)
  n.cex('alpha', weth, 2_000)
  n.pool('quiet-1', meme, weth, 1 / 2_000, { depth: 100_000 })
  n.now += 50_000
  n.cex('alpha', weth, 2_000)
  n.pool('quiet-2', meme, weth, 3 / 2_000, { depth: 100_000 })
  n.pool('linked', second, meme, 2)
  const p = n.read(meme)
  assert.ok([1, 3].includes(p.price))
  assert.equal(p.trust, 'yellow')
  assert.equal(p.why.sourceDisagreement, true)
  assert.ok(p.why.spreadPct > 50)
  const linked = n.book.snapshots.get(second.id)
  assert.equal(linked.trust, 'red')
  assert.equal(linked.why.quoteDisagreement, true)
  n.now += 1_000
  n.cex('alpha', weth, 2_000)
  n.pool('quiet-1', meme, weth, 1 / 2_000, { volume: 30_000, depth: 100_000, at: start + 1_000 })
  n.pool('quiet-2', meme, weth, 3 / 2_000, { volume: 10_000, depth: 100_000 })
  assert.equal(n.read(meme).trust, 'red')
})

test('history written by a ticker that named another token is withheld and then reset', t => {
  const n = fixture(t)
  n.registry.assets.get(legacy.id).rank = 346
  n.store.recordPrices([
    { asset: legacy.id, price: '0.19', at: start - 7 * day },
    { asset: legacy.id, price: '0.1903', at: start - day },
    { asset: legacy.id, price: '0.1811', at: start - hour },
  ])
  const reference = n.store.writer.prepare('INSERT OR REPLACE INTO engine_references VALUES (?,?,?,?)')
  const tick = () => {
    n.cex('theta', weth, 2_000)
    for (const venue of venues.slice(0, -1)) n.cex(venue, legacy, 0.1815, { volume: 1e6 })
    reference.run(legacy.id, 'llama-prices', 0.9938, n.now)
  }
  n.pool('old-v3', legacy, weth, 0.992 / 2_000, { depth: 25_000, at: start })
  tick()
  let p = n.read(legacy)
  assert.ok(p.price > 0.99 && p.price < 1, String(p.price))
  assert.equal(p.why.sourceDisagreement, true)
  assert.equal(p.change24h, null, 'no +422% from the old ticker history')
  assert.equal(p.change1h, null)
  assert.equal(p.change7d, null)
  n.now += 11 * minute
  tick()
  p = n.read(legacy)
  assert.equal(p.change24h, null)
  for (const tf of ['1h', '1d']) {
    assert.ok(!n.store.candles({ asset: legacy.id, tf }).some(b => +b.close < 0.5), tf + ' bars from the old ticker are gone')
  }
})
