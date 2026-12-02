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
