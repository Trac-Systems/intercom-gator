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
  // A view never seen before waits for its own list, and a failed fresh build falls back to the last finished one.
  q.readMarketList = async () => { throw new Error('book went away') }
  await assert.rejects(q.marketListAsync({ ...options, offset: 20 }), /went away/)
  assert.deepEqual(await q.marketListAsync(options), first)
})
