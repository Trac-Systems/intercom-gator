import assert from 'node:assert/strict'
import test from 'node:test'
import { finishSteps } from '../../store/src/work-slices.js'
import { POOL_ADMISSION_MAX_ASSETS } from '../src/aggregate/pool-depths.js'
import { BOOK_TIME, wideBook } from './fixtures/wide-book.js'

test('a second rebuild reads no pool depth again for an unchanged book', async t => {
  const { book, update, close } = wideBook(3000, { dex: true })
  t.after(close)
  update()
  book.rebuildNow(BOOK_TIME)
  const assets = finishSteps(book.dexAssets(book.snapshots))
  assert.ok(assets.size >= 500, `fixture has DEX assets (${assets.size})`)
  const read = book.poolDepth.bind(book)
  let reads = 0
  book.poolDepth = function* (...args) { reads++; return yield* read(...args) }
  const first = finishSteps(book.poolAdmissionDepths(assets))
  const firstReads = reads
  assert.equal(firstReads, assets.size)
  const second = finishSteps(book.poolAdmissionDepths(assets))
  assert.equal(reads, firstReads, 'every depth came from the cache')
  assert.deepEqual(second, first)
})

test('the pool depth cache holds a large node\'s priced DEX assets with room to grow', () => {
  // Owner node 12-03: 273,468 priced assets with DEX markets, 529,092 assets on DEX markets in all.
  assert.ok(POOL_ADMISSION_MAX_ASSETS >= 3 * 273_468 && POOL_ADMISSION_MAX_ASSETS > 529_092)
})
