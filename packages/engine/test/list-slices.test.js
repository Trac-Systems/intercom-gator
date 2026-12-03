import assert from 'node:assert/strict'
import test from 'node:test'
import { BOOK_TIME, wideBook } from './fixtures/wide-book.js'

test('a paged Markets snapshot matches the synchronous collapsed list', async t => {
  const { engine, book, update, close } = wideBook(4000, { dex: true })
  t.after(close)
  update()
  book.rebuildNow(BOOK_TIME)
  for (const options of [
    { sort: 'marketCap', order: 'desc', limit: 100, offset: 75 },
    { include: 'hidden', sort: 'symbol', chain: 'ethereum', limit: 100, offset: 500 },
    { tab: 'watch', limit: 100 },
  ]) {
    const expected = engine.queries.marketList(options)
    engine.queries.lists = undefined
    assert.deepEqual(await engine.queries.marketListAsync(options), expected)
  }
})

test('discovery metrics count trades across pages and the pending overlay', async t => {
  const { engineData } = await import('../src/intel/market-data.js')
  const { migrations } = await import('../src/intel/index.js')
  const { evmTrades } = await import('../src/sources/evm-trades.js')
  const { engine, store, ids, close } = wideBook(80, { dex: true, extraMigrations: migrations })
  t.after(close)
  const market = [...engine.registry.markets.values()].find(m => m.base === ids[0])
  const save = store.writer.prepare('INSERT INTO main.engine_trades VALUES (?,?,?,?,?)')
  const pending = evmTrades(store)
  store.transaction(() => {
    for (let i = 0; i < 2048; i++) {
      if (i % 2) save.run(market.id, i, 0, BOOK_TIME - (i % 7), 1)
      else pending.save.run(market.id, i, 0, BOOK_TIME - (i % 7), 1)
    }
    save.run(market.id, 2048, 0, BOOK_TIME - 86400_001, 1)
  })
  const data = engineData(engine), expected = data.metricsFor(ids[0])
  const metrics = data.metricsSteps(ids[0], BOOK_TIME)
  assert.equal(metrics.next().done, false)
  // Pending trades can move to disk between scans without being counted twice.
  store.flushObservations()
  let step
  do { step = metrics.next() } while (!step.done)
  assert.equal(expected.trades, 2048)
  assert.deepEqual(step.value, expected)
})

test('a request gets the last finished Markets list at once while a slow fresh one builds, then the fresh one', async t => {
  const { LIST_WAIT_MS } = await import('../src/aggregate/queries.js')
  const { engine, book, update, close } = wideBook(400, { dex: true })
  t.after(close)
  update()
  book.rebuildNow(BOOK_TIME)
  engine.queries.listFreshMs = 0 // these cases exercise the build path; reuse is tested separately
  const q = engine.queries, options = { sort: 'marketCap', order: 'desc', limit: 20 }
  const first = await q.marketListAsync(options)
  assert.equal(first.items.length, 20)
  // The next book generation's list is slow (as when its slices queue behind a rebuild).
  const read = q.readMarketList.bind(q)
  let release, calls = 0
  q.readMarketList = async opts => { calls++; await new Promise(r => { release = r }); return { ...(await read(opts)), fresh: true } }
  const started = performance.now()
  const served = await q.marketListAsync(options)
  assert.ok(performance.now() - started < LIST_WAIT_MS + 200, 'served without waiting for the slow build')
  assert.deepEqual(served, first)
  assert.deepEqual(await q.marketListAsync(options), first, 'a second request shares the same build')
  assert.equal(calls, 1)
  release()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(q.lastLists.get(JSON.stringify(options)).result.fresh, true, 'the finished fresh list replaced the old one')
  q.readMarketList = read
  const quick = performance.now(), again = await q.marketListAsync(options)
  assert.ok(performance.now() - quick < LIST_WAIT_MS, 'the cached generation answers directly')
  assert.deepEqual(again, first)
  // A list never built before waits for its own build, and a failed fresh build falls back to the last finished one.
  q.readMarketList = async () => { throw new Error('book went away') }
  await assert.rejects(q.marketListAsync({ ...options, sort: 'symbol', order: 'asc' }), /went away/)
  assert.deepEqual(await q.marketListAsync(options), first)
})

test('a Markets list finishes even when the book rebuilds during every slice (12-03 large node: Trending never loaded)', async t => {
  const { engine, book, update, close } = wideBook(1500, { dex: true })
  t.after(close)
  update()
  book.rebuildNow(BOOK_TIME)
  engine.queries.listFreshMs = 0 // these cases exercise the build path; reuse is tested separately
  const q = engine.queries, options = { tab: 'trending', limit: 50 }
  const expected = q.marketList(options)
  q.lists = undefined
  // Each yielded slice sees a new book generation, as when rebuilds outpace a list build.
  const steps = q.marketListSteps.bind(q)
  let swaps = 0
  q.marketListSteps = function* (...args) {
    const inner = steps(...args)
    for (;;) {
      const { done, value } = inner.next()
      if (done) return value
      book.snapshots = new Map(book.snapshots); swaps++
      yield value
    }
  }
  const result = await Promise.race([q.marketListAsync(options), new Promise((_, reject) => setTimeout(() => reject(new Error('list never finished')), 5000))])
  assert.ok(swaps > 2)
  assert.deepEqual(result.items.map(r => r.id), expected.items.map(r => r.id))
})

test('a Markets list older than LIST_STALE_MS is still served at once while its new build runs', async t => {
  const { LIST_WAIT_MS, LIST_STALE_MS, LIST_SERVE_MAX_MS } = await import('../src/aggregate/queries.js')
  const { engine, book, update, close } = wideBook(200, { dex: true })
  t.after(close)
  update()
  book.rebuildNow(BOOK_TIME)
  engine.queries.listFreshMs = 0 // these cases exercise the build path; reuse is tested separately
  const q = engine.queries, options = { tab: 'gainers', limit: 20 }
  const first = await q.marketListAsync(options), key = JSON.stringify(options)
  q.lastLists.get(key).at = Date.now() - LIST_STALE_MS - 60_000
  const read = q.readMarketList.bind(q)
  let release
  q.readMarketList = async opts => { await new Promise(r => { release = r }); return read(opts) }
  const started = performance.now()
  assert.deepEqual(await q.marketListAsync(options), first)
  assert.ok(performance.now() - started < LIST_WAIT_MS + 200)
  release(); await new Promise(r => setTimeout(r, 20))
  // Past LIST_SERVE_MAX_MS the request waits for the new list again.
  q.lastLists.get(key).at = Date.now() - LIST_SERVE_MAX_MS - 1
  q.readMarketList = async () => ({ items: [], total: 0, hidden: {}, fresh: true })
  assert.equal((await q.marketListAsync(options)).fresh, true)
})

test('large nodes allow ~60 s old prices and space rebuilds up to 45 s; small nodes keep 15 s / 10 s', async t => {
  const { LARGE_READ_LIMIT_MS } = await import('../src/aggregate/book.js')
  const { book, update, close } = wideBook(50, { dex: true })
  t.after(() => { clearTimeout(book.rebuildTimer); close() })
  update()
  book.rebuildNow(BOOK_TIME)
  book.rebuildMs = 500
  assert.equal(book.readLimitMs(), 15_000)
  book.rebuildMs = 10_000
  assert.equal(book.readLimitMs(), LARGE_READ_LIMIT_MS)
  book.refreshed = book.clock(); book.rebuilding = null; clearTimeout(book.rebuildTimer); book.rebuildTimer = null
  book.scheduleRebuild()
  assert.equal(book.rebuildTimer._idleTimeout, 40_000, '4 x a 10 s rebuild, under the 45 s large-node cap')
  clearTimeout(book.rebuildTimer); book.rebuildTimer = null; book.rebuildMs = 2_000
  book.scheduleRebuild()
  assert.equal(book.rebuildTimer._idleTimeout, 8_000)
  clearTimeout(book.rebuildTimer); book.rebuildTimer = null
})

test('any page of a finished list answers at once while a new build runs, and warming builds the default tabs', async t => {
  const { LIST_WAIT_MS, LIST_WARM_TABS } = await import('../src/aggregate/queries.js')
  const { engine, book, update, close } = wideBook(300, { dex: true })
  t.after(() => { engine.queries.stopWarming(); close() })
  update()
  book.rebuildNow(BOOK_TIME)
  engine.queries.listFreshMs = 0 // these cases exercise the build path; reuse is tested separately
  const q = engine.queries
  q.warmLists({ intervalMs: 3_600_000 })
  await q.warming
  for (const tab of LIST_WARM_TABS) assert.ok(q.fullLists.has(q.listKey({ tab })), `warm ${tab}`)
  const expected = q.marketList({ tab: 'gainers', limit: 20, offset: 20 })
  const read = q.readMarketList.bind(q)
  let release
  q.readMarketList = async opts => { await new Promise(r => { release = r }); return read(opts) }
  const started = performance.now()
  const page = await q.marketListAsync({ tab: 'gainers', limit: 20, offset: 20 })
  assert.ok(performance.now() - started < LIST_WAIT_MS + 200, 'an unseen page of a warm list does not wait')
  assert.deepEqual(page.items.map(r => r.id), expected.items.map(r => r.id))
  assert.equal(page.total, expected.total)
  release(); await new Promise(r => setTimeout(r, 20))
  q.readMarketList = read
})

test('a list finished less than LIST_FRESH_MS ago answers without starting a new build', async t => {
  const { LIST_FRESH_MS } = await import('../src/aggregate/queries.js')
  const { engine, book, update, close } = wideBook(200, { dex: true })
  t.after(close)
  update()
  book.rebuildNow(BOOK_TIME)
  const q = engine.queries, options = { tab: 'losers', limit: 20 }
  const first = await q.marketListAsync(options)
  const read = q.readMarketList.bind(q)
  let calls = 0
  q.readMarketList = async opts => { calls++; return read(opts) }
  assert.deepEqual(await q.marketListAsync(options), first)
  assert.deepEqual((await q.marketListAsync({ ...options, offset: 20 })).total, first.total, 'another page of the same list')
  assert.equal(calls, 0, 'no new scan within LIST_FRESH_MS')
  q.lastLists.get(JSON.stringify(options)).at -= LIST_FRESH_MS
  q.fullLists.get(q.listKey(options)).at -= LIST_FRESH_MS
  await q.marketListAsync(options); await new Promise(r => setTimeout(r, 20))
  assert.equal(calls, 1, 'an older list starts one new build')
})
