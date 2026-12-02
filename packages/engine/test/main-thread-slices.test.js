import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { BOOK_TIME, wideBook } from './fixtures/wide-book.js'

// Shared CI runners are slower and noisier than a node's machine; 0.1.47 needed about 300 ms here.
const MAX_SLICE_MS = process.env.CI ? 250 : 100

async function measure(t, label, iterator, between = () => {}) {
  const cpu = process.threadCpuUsage ?? process.cpuUsage
  let max = 0, wall = 0, count = 0
  for (;;) {
    const start = performance.now(), before = cpu()
    const step = iterator.next()
    const elapsed = cpu(before)
    max = Math.max(max, (elapsed.user + elapsed.system) / 1000)
    wall = Math.max(wall, performance.now() - start)
    count++
    between()
    if (step.done) break
    await setImmediate()
  }
  t.diagnostic(`${label}: ${count} slices, max ${max.toFixed(1)} ms thread CPU, ${wall.toFixed(1)} ms elapsed`)
  assert.ok(count > 1, `${label} yielded`)
  assert.ok(max < MAX_SLICE_MS, `${label} peaked at ${max.toFixed(1)} ms CPU`)
}

test('a wide rebuild publishes prices, trust and ranks together and preserves candles', async t => {
  const reference = wideBook(12_000, { dex: true }), sliced = wideBook(12_000, { dex: true })
  t.after(() => { reference.close(); sliced.close() })
  const check = ({ book, store }) => ({
    snapshots: book.snapshots,
    markets: book.marketPrices,
    prices: store.reader.prepare('SELECT * FROM prices ORDER BY asset').all(),
    ranks: store.reader.prepare('SELECT id,segment_asset_rank(id,rank) AS rank FROM assets ORDER BY id').all(),
    candles: store.reader.prepare('SELECT * FROM candles ORDER BY asset,tf,ts').all(),
  })
  for (const [round, now] of [BOOK_TIME, BOOK_TIME + 60_000].entries()) {
    const previous = sliced.book.snapshots
    const watched = [sliced.ids[0], sliced.ids[508], sliced.ids.at(-1)]
    const read = () => watched.map(id => {
      const { at, trust, price, rank, visibility } = sliced.store.getAsset(id)
      return { id, at, trust, price, rank, visibility }
    })
    const before = read()
    reference.update(round, now, round)
    sliced.update(round, now, round)
    reference.book.rebuildNow(now)
    const after = watched.map(id => {
      const { at, trust, price, rank, visibility } = reference.store.getAsset(id)
      return { id, at, trust, price, rank, visibility }
    })
    await measure(t, `rebuild ${round + 1}`, sliced.book.rebuildSteps(now, true), () => {
      assert.deepEqual(read(), sliced.book.snapshots === previous ? before : after)
    })
    await measure(t, `deferred flush ${round + 1}`, sliced.store.deferred.flushSteps())
    assert.deepEqual(check(sliced), check(reference))
  }
})
