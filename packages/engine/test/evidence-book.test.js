import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openStore } from '@gator/store'
import { MarketBook } from '../src/aggregate/book.js'
import { ObservationExchange, channelFor } from '../src/obs/index.js'
import { Registry } from '../src/registry/index.js'
import { migrations } from '../src/schema.js'
import { seedMemo, seedMemoKey } from '../src/sources/seed-memo.js'

const own = 'a'.repeat(64), peer = 'b'.repeat(64)
const asset = 'bitcoin:native', second = 'other:native'
const market = 'cex:spot:BTC-USD'
const catalog = {
  assets: [
    { id: asset, symbol: 'BTC', name: 'Bitcoin', rank: 1 },
    { id: second, symbol: 'OTHER', name: 'Other Bitcoin', rank: 2 },
  ],
  chains: [],
  exchanges: [{ id: 'spot' }],
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gator-evidence-book-'))
  let store, book, registry
  let now = 1_790_000_000_000
  const clock = () => now
  const open = () => {
    store = openStore({ file: join(dir, 'gator.db'), migrations, segmented: true, clock })
    registry = new Registry(store, catalog)
    registry.cex('spot', 'BTC', 'USD')
    book = new MarketBook({ store, registry, ownKey: own, clock })
    return { store, registry, book }
  }
  const close = () => { book.stop(); store.close() }
  t.after(() => { try { close() } finally { rmSync(dir, { force: true, recursive: true }) } })
  return {
    open, close, clock, advance: ms => { now += ms },
    write(reporter, price, ts = now) {
      book.ingest(reporter, [[market, price, '100', null, null, null, ts]], reporter === own)
    },
  }
}

test('segment-backed comparisons, prices and latest quotes survive retention and restart', t => {
  const node = setup(t)
  let { store, book } = node.open()
  const start = node.clock()
  node.write(peer, '10.01')
  node.write(own, '10')
  assert.equal(store.checkedPrices(market, peer, start, start).length, 1)
  assert.equal(store.evidence.comparisons.latestSpot([market]).price, '10')
  assert.equal(book.refresh().get(asset).price, 10)
  assert.equal(store.getAsset(asset).visibility, 'live')
  assert.equal(store.candles({ asset, tf: '1h' })[0].close, '10')
  assert.equal(store.reader.prepare('SELECT count(*) AS n FROM obs').get().n, 0)
  // A pending check persisted with standing must still appear as one candidate.
  assert.equal(store.reader.prepare('SELECT agreements FROM engine_standing WHERE reporter=?').get(peer).agreements, 1)
  assert.deepEqual(store.checkedPrices(market, peer, start, start), ['10.01'])
  node.close()

  ;({ store, book } = node.open())
  assert.equal(book.refresh().get(asset).price, 10)
  assert.deepEqual(store.checkedPrices(market, peer, start, start), ['10.01'])
  assert.equal(store.evidence.comparisons.latestSpot([market]).srcTs, start)
  node.advance(2 * 3_600_000 + 60_000)
  store.prune({ sync: true, now: node.clock() })
  assert.equal(store.observationFileBytes(), 0)
  node.close()

  ;({ store, book } = node.open())
  book.refresh()
  assert.equal(book.latest.get(market).get(own).srcTs, start)
  assert.deepEqual(store.checkedPrices(market, peer, start, start), ['10.01'])
  assert.equal(store.evidence.comparisons.latestSpot([market]).price, '10')
})

test('a market rebind retires its latest segment quote without losing historical evidence', t => {
  const node = setup(t)
  let { store, registry, book } = node.open()
  const start = node.clock()
  node.write(own, '10')
  assert.ok(book.latest.has(market))
  registry.register({ ...registry.markets.get(market), base: second })
  assert.equal(book.latest.has(market), false)
  assert.equal(store.nearestObservation(market, own, start, 0).price, '10')
  node.close()
  ;({ store, book } = node.open())
  book.refresh()
  assert.equal(book.latest.has(market), false)
  assert.equal(store.nearestObservation(market, own, start, 0).price, '10')
  node.advance(1000)
  node.write(own, '11')
  assert.equal(book.latest.get(market).get(own).price, '11')
})

test('ordinary comparison evidence survives restart before its indexes are compacted', t => {
  const node = setup(t)
  let { store, book } = node.open()
  const start = node.clock()
  node.write(own, '10')
  node.write(peer, '10.01')
  store.flushObservations()
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_evidence_checks').get().n, 0)
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_evidence_batches').get().n, 1)
  node.close()
  ;({ store, book } = node.open())
  assert.deepEqual(store.checkedPrices(market, peer, start, start), ['10.01'])
  assert.equal(store.evidence.comparisons.latestSpot([market]).price, '10')
  store.prune({ sync: true, now: node.clock() })
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_evidence_checks').get().n, 1)
  assert.deepEqual(store.checkedPrices(market, peer, start, start), ['10.01'])
})

test('comparison compaction appends packed rows and retains the last displayed evidence on expiry', t => {
  const node = setup(t)
  let { store } = node.open()
  const start = node.clock()
  const markets = Array.from({ length: 256 }, (_, i) => market + i)
  store.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  for (let batch = 0; batch < 60; batch++) {
    node.advance(5000)
    store.transaction(() => {
      for (const [i, id] of markets.entries()) {
        const seq = i + batch * markets.length + 1
        const srcTs = node.clock()
        assert.ok(store.evidence.comparisons.check({ seq, market: id, price: '11', reporter: peer, srcTs }))
        assert.ok(store.evidence.comparisons.spot(id, peer, { id: -seq, seq, price: '11', srcTs }))
      }
    })
    store.flushObservations()
  }
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_evidence_checks').get().n, 0)
  assert.ok(store.writer.prepare('SELECT count(*) AS n FROM engine_evidence_packs').get().n > 0)
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_last_spot').get().n, 0)
  assert.ok(store.writer.prepare('SELECT count(*) AS n FROM engine_last_spot_batches').get().n > 0)
  assert.ok(statSync(store.file + '-wal').size < 1280 * 1024)
  node.close()
  ;({ store } = node.open())
  const id = markets[0], first = start + 5000, latest = node.clock()
  assert.deepEqual(store.checkedPrices(id, peer, first, first), ['11'])
  assert.equal(store.evidence.comparisons.latestSpot([id]).srcTs, latest)
  assert.equal(store.evidence.comparisons.check({ seq: 1, market: id, price: '11', reporter: peer, srcTs: first }), false)
  node.advance(3 * 3_600_000)
  store.prune({ sync: true, now: node.clock() })
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_last_spot_batches').get().n, 0)
  assert.deepEqual(store.checkedPrices(id, peer, first, first), [])
  assert.deepEqual(store.checkedPrices(id, peer, latest, latest), ['11'])
  assert.equal(store.evidence.comparisons.latestSpot([id]).srcTs, latest)
})

test('retiring a latest-spot frame only materializes markets that still use it', t => {
  const node = setup(t)
  let { store } = node.open()
  const quiet = market + '-quiet', start = node.clock()
  for (let i = 0; i < 17 * 60; i++) {
    const srcTs = node.clock(), seq = i + 2
    store.transaction(() => {
      if (!i) store.evidence.comparisons.spot(quiet, peer, { id: -1, seq: 1, price: '5', srcTs })
      store.evidence.comparisons.spot(market, peer, { id: -seq, seq, price: '6', srcTs })
    })
    store.flushObservations()
    node.advance(5000)
  }
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_last_spot_batches').get().n, 16)
  assert.deepEqual(store.writer.prepare('SELECT market FROM engine_last_spot').all().map(row => row.market), [quiet])
  node.close()
  ;({ store } = node.open())
  assert.equal(store.evidence.comparisons.latestSpot([quiet]).srcTs, start)
  assert.equal(store.evidence.comparisons.latestSpot([market]).srcTs, node.clock() - 5000)
})

test('the live receive path commits several envelopes together in receive order', async t => {
  const node = setup(t)
  const { store, registry, book } = node.open()
  const channel = channelFor(market), digest = '0123456789abcdef'
  let transactions = 0
  const exchange = new ObservationExchange({
    transport: { publicKey: own, off() {} },
    clock: node.clock, digest,
    classify: rows => registry.acceptObservations(rows),
    ingest: (...args) => book.ingest(...args),
    receiveTransaction(fn) {
      transactions++
      store.evidence.prepareIngest()
      store.transaction(() => fn(store.transaction))
    },
  })
  const receive = price => exchange.receive(channel, {
    channel, from: peer, message: { t: 'obs', v: 1, b: digest, at: node.clock(),
      o: [[market, price, '100', '1000', null, null, node.clock()]] },
  })
  const start = node.clock()
  receive('10')
  node.advance(50)
  receive('11')
  assert.equal(store.nearestObservation(market, peer, start, 0), undefined)
  await exchange.stop()
  assert.equal(transactions, 1)
  assert.deepEqual(store.observations({ market }).map(row => [row.at, row.price]), [[start, '10'], [start + 50, '11']])
})

test('peer market identities can wait for a batch, and accepted quotes persist their market atomically', t => {
  const node = setup(t)
  const { store, registry, book } = node.open()
  const now = node.clock(), added = 'cex:spot:OTHER-USD', idle = 'cex:spot:BTC-OTHER'
  const accepted = [added, '2', '100', '200', null, null, now]
  assert.deepEqual(registry.acceptObservations([accepted, [idle]]), [true, true])
  assert.equal(store.getMarket(added), undefined)
  assert.equal(store.getMarket(idle), undefined)
  book.ingest(peer, [accepted], false)
  assert.equal(store.getMarket(added).base, second)
  assert.equal(store.nearestObservation(added, peer, now, 0).price, '2')
  assert.equal(store.getMarket(idle), undefined)
  store.flushObservations()
  assert.equal(store.getMarket(idle).quote, second)
})

test('venue symbol refreshes coalesce without rewriting the market pair', t => {
  const node = setup(t)
  let { store, registry } = node.open()
  registry.cex('spot', 'BTC', 'USD', 'original')
  store.flushObservations()
  const symbol = () => store.reader.prepare('SELECT symbol FROM engine_market_data WHERE market=?').get(market).symbol
  assert.equal(symbol(), 'original')
  store.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  for (const alias of ['first', 'second', 'original'])
    assert.equal(registry.cex('spot', 'BTC', 'USD', alias).symbol, alias)
  store.flushObservations()
  assert.equal(statSync(store.file + '-wal').size, 0)
  registry.cex('spot', 'BTC', 'USD', 'final')
  assert.throws(() => store.transaction(() => {
    registry.cex('spot', 'BTC', 'USD', 'rolled back')
    throw new Error('rollback alias')
  }), /rollback alias/)
  assert.equal(registry.markets.get(market).symbol, 'final')
  assert.equal(symbol(), 'original')
  node.close()
  ;({ store, registry } = node.open())
  assert.equal(registry.markets.get(market).symbol, 'final')
  assert.equal(symbol(), 'final')
})

test('factory seed retries stay exact through the compact memo and restart', t => {
  const node = setup(t)
  let { store } = node.open()
  let memo = seedMemo(store)
  const now = node.clock(), keys = Array.from({ length: 256 }, (_, i) => seedMemoKey('probe-' + i))
  for (const [i, key] of keys.entries()) memo.record('chain', key, now, now + 7000 + i)
  assert.equal(memo.retryAt('chain', keys[10], now), now + 7010)
  assert.throws(() => store.transaction(() => {
    memo.record('chain', keys[10], now, now + 20_000)
    throw new Error('rollback')
  }), /rollback/)
  assert.equal(memo.retryAt('chain', keys[10], now), now + 7010)
  store.flushObservations()
  const frame = store.reader.prepare('SELECT count(*) AS n,total(length(payload)) AS bytes FROM engine_seed_memo_frames').get()
  assert.equal(frame.n, 1)
  assert.ok(frame.bytes < 6000, 'a page of probes is one compact write')
  node.close()

  ;({ store } = node.open())
  memo = seedMemo(store)
  assert.deepEqual(keys.map(key => memo.retryAt('chain', key, now)), keys.map((_, i) => now + 7000 + i))
  assert.equal(memo.retryAt('chain', seedMemoKey('not present'), now), undefined)
  assert.equal(memo.nextRetry('chain', now + 7100), now + 7101)
})
