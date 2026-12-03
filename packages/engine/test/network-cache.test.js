import test from 'node:test'
import assert from 'node:assert/strict'
import { Queries } from '../src/aggregate/queries.js'

// GET /api/v1/network is polled by every open dashboard; it must not walk every market on each call.
test('network() counts under-covered markets at most every 15 s', () => {
  let now = 1_000_000, ranked = 0, covered = 2
  const markets = new Map([['a', { id: 'a' }], ['b', { id: 'b' }], ['c', { id: 'c' }]])
  const engine = {
    clock: () => now,
    store: {
      reader: { prepare: () => ({ get: () => ({ harnessesSeen24h: 1, lastUpdate: now, n: 1 }) }) },
      reportsSince: () => 0, fileBytes: () => 0, observationFileBytes: () => 0, limits: { storeBudgetMB: 1 }, onPrune: () => {},
    },
    registry: { markets, assets: new Map(), marketRank: () => { ranked++; return 1 } },
    book: { coverage: id => (id === 'a' || covered > 2 ? 9 : 0), unprovenIngest: { dropped1h: () => 0 } },
    budget: { used: 0, limit: 1 },
    scheduler: { targets: [1, 1, 1] },
    transport: { publicKey: 'me', peerCount: () => 0 },
  }
  const queries = new Queries(engine)
  assert.equal(queries.network().coverage.underCovered, 2)
  assert.equal(ranked, 3)
  now += 5_000
  covered = 3
  assert.equal(queries.network().coverage.underCovered, 2, 'cached within 15 s')
  assert.equal(ranked, 3)
  now += 10_000
  assert.equal(queries.network().coverage.underCovered, 0, 'recounted after 15 s')
  assert.equal(ranked, 6)
  markets.set('d', { id: 'd' })
  queries.network()
  assert.equal(ranked, 10, 'a changed market list recounts at once')
})

test('a large book serves the last under-covered count and recounts in background slices', async () => {
  let now = 1_000_000, covered = false
  const markets = new Map(Array.from({ length: 2000 }, (_, i) => ['m' + i, { id: 'm' + i }]))
  const engine = {
    clock: () => now,
    store: {
      reader: { prepare: () => ({ get: () => ({ harnessesSeen24h: 1, lastUpdate: now, n: 1 }) }) },
      reportsSince: () => 0, fileBytes: () => 0, observationFileBytes: () => 0, limits: { storeBudgetMB: 1 }, onPrune: () => {},
    },
    registry: { markets, assets: new Map(), marketRank: () => 1 },
    book: { coverage: () => (covered ? 9 : 0), unprovenIngest: { dropped1h: () => 0 } },
    budget: { used: 0, limit: 1 },
    scheduler: { targets: [1, 1, 1] },
    transport: { publicKey: 'me', peerCount: () => 0 },
  }
  const queries = new Queries(engine)
  queries.underCoveredSyncMax = 100
  assert.equal(queries.network().coverage.underCovered, 2000, 'the first count is inline')
  covered = true
  markets.set('new', { id: 'new' })
  assert.equal(queries.network().coverage.underCovered, 2000, 'a changed market count alone does not recount a large book')
  now += 15_000
  assert.equal(queries.network().coverage.underCovered, 2000, 'a due recount runs in the background')
  assert.ok(queries.underCoveredRun)
  await queries.underCoveredRun
  assert.equal(queries.network().coverage.underCovered, 0)
})
