import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { loadBundle } from '@gator/bundle'
import { openStore } from '@gator/store'
import { migrations as socialMigrations } from '@gator/social'
import { Engine, migrations } from '../src/index.js'
import { derivativeJobs } from '../src/sources/derivatives.js'

const start = Date.UTC(2026, 10, 20, 12)
const DAY = 86400_000
const peer = 'b'.repeat(64)

class Transport extends EventEmitter {
  publicKey = 'a'.repeat(64)
  topics = new Map()
  channels() { return [...this.topics.keys()] }
  async join(channel, policy) { this.topics.set(channel, policy); return true }
  async leave(channel) { return this.topics.delete(channel) }
  send() { return true }
}

async function fixture(t) {
  const bundle = structuredClone(loadBundle())
  bundle.exchanges = bundle.exchanges.filter(s => s.id === 'bitstamp')
  bundle.tokens.tokens = bundle.tokens.tokens.filter(token => token.coin === 'tether-usdt')
  const store = openStore({ file: ':memory:', profile: 'small', migrations: [...migrations, ...socialMigrations] })
  let now = start
  const engine = new Engine({ bundle, transport: new Transport(), store, clock: () => now, backgroundJobs: [], random: () => 0.5,
    rpcConfig: { bundleDigest: '0'.repeat(64), fetch: () => assert.fail('Unexpected HTTP read'), timeout: 500, retries: 0,
      requestsPerMinute: 60 } })
  await engine.start()
  clearTimeout(engine.timer)
  t.after(async () => { await engine.stop(); store.close() })
  const book = engine.book
  const market = (base, quote) => engine.registry.cex('bitstamp', base, quote)
  const row = (m, price, at = now) => [m.id, String(price), 1, String(price), null, null, at]
  /** The mirror's rows against a fresh read of engine_latest + obs (order is not part of the contract). */
  const table = () => {
    const saved = book.latest
    book.latest = null
    book.checkLatest(now)
    const fresh = book.latest
    book.latest = saved
    return fresh
  }
  const flat = latest => [...latest].flatMap(([m, rows]) => [...rows].map(([r, l]) => JSON.stringify([m, r, l]))).sort()
  const same = message => assert.deepEqual(flat(book.latest), flat(table()), message)
  return { engine, store, book, market, row, same, now: () => now, advance: ms => { now += ms } }
}

test('the in-memory latest rows always equal engine_latest joined to obs', async t => {
  const { engine, store, book, market, row, same, now, advance } = await fixture(t)
  const btc = market('BTC', 'USD'), eth = market('ETH', 'USD')
  engine.publish([row(btc, 100_000), row(eth, 3_000)])
  book.refresh()
  assert.ok(book.latest.size >= 2, 'loaded on the first rebuild')
  same('after the first load')

  advance(30_000)
  engine.publish([row(btc, 100_500)])
  book.ingest(peer, [row(btc, 100_400), row(eth, 3_010)], false)
  same('own and peer receipts')
  assert.equal(book.latest.get(btc.id).get(engine.transport.publicKey).price, '100500')

  // An older receipt never replaces the latest one.
  book.ingest(peer, [row(btc, 99_000, now() - 20_000)], false)
  same('older receipt')
  assert.equal(book.latest.get(btc.id).get(peer).price, '100400')

  // The 24 h prune deletes rows older than a day; the mirror drops the same rows.
  advance(DAY + 60_000)
  engine.publish([row(eth, 3_100)])
  store.prune({ sync: true, now: now() })
  same('after the prune')
  assert.equal(book.latest.has(btc.id), false)

  // A market re-mapped to another pair loses its rows.
  engine.registry.register({ ...engine.registry.markets.get(eth.id), base: btc.base })
  same('after a re-mapped market')
  assert.equal(book.latest.has(eth.id), false)
})

test('drift between the mirror and engine_latest reloads it within a minute', async t => {
  const { engine, store, book, market, row, same, advance } = await fixture(t)
  const btc = market('BTC', 'USD')
  engine.publish([row(btc, 100_000)])
  book.refresh()
  advance(10_000)
  // An outer transaction that rolls back undoes the write after ingest mirrored it.
  assert.throws(() => store.transaction(() => {
    engine.publish([row(btc, 101_000)])
    throw new Error('rolled back')
  }), /rolled back/)
  assert.equal(book.latest.get(btc.id).get(engine.transport.publicKey).price, '101000')
  advance(60_000)
  book.dirty = true
  book.refresh()
  assert.equal(book.latestReloads, 1)
  same('reloaded')
  assert.equal(book.latest.get(btc.id).get(engine.transport.publicKey).price, '100000')
})

const settle = async book => { while (book.rebuilding || book.rebuildTimer) await new Promise(r => setImmediate(r)) }

test('a read never waits for a rebuild, even an old one: it rebuilds in the background, in slices', async t => {
  const { engine, book, market, row, advance } = await fixture(t)
  const btc = market('BTC', 'USD')
  engine.publish([row(btc, 100_000)])
  book.maxStaleMs = 4000
  book.dirty = true
  book.refreshed = -Infinity
  assert.equal(book.refresh(), book.persistedPrices.startup)
  assert.equal(book.refreshed, -Infinity, 'the first read leaves the rebuild to the background')
  await settle(book)
  assert.ok(book.refreshed > -Infinity)
  let rebuilds = 0
  const rank = engine.registry.rankMarkets.bind(engine.registry)
  engine.registry.rankMarkets = (...args) => { rebuilds++; return rank(...args) }
  const before = { snapshots: book.snapshots, prices: book.marketPrices }
  // Spacing uses the first rebuild's real cost against the test clock: a slow runner must not push the next one out.
  book.rebuildMs = 0
  advance(5_000)
  engine.publish([row(btc, 101_000)])
  // Due (dirty, 5 s old): the read returns the last rebuild and leaves the new one to the background.
  assert.equal(book.refresh(), before.snapshots)
  assert.equal(rebuilds, 0)
  assert.ok(book.rebuildTimer)
  book.sliceMs = 0
  // Wait for the timer itself, not a fixed delay: a busy runner may fire it late.
  while (book.rebuildTimer) await new Promise(r => setImmediate(r))
  assert.ok(book.rebuilding, 'the rebuild yields between slices' +
    (book.rebuildError ? ': ' + book.rebuildError.message : ', rebuilds ' + rebuilds + ', refreshed ' + book.refreshed))
  // Between slices every reader sees the whole previous rebuild.
  assert.equal(book.snapshots, before.snapshots)
  assert.equal(book.marketPrices, before.prices)
  assert.equal(book.refresh(), before.snapshots)
  advance(1_000)
  engine.publish([row(btc, 102_000)])
  await settle(book)
  assert.equal(rebuilds, 1)
  assert.notEqual(book.snapshots, before.snapshots)
  // Rows are read when the rebuild reaches them (with 0 ms slices: after the ingest above).
  assert.equal(book.marketPrices.get(btc.id).price, 102_000)
  assert.equal(book.dirty, true, 'an ingest during the rebuild leaves the book dirty for the next one')
  // A read older than 15 s never rebuilds inside the read (it froze the daemon for 8-10 s on the owner node 11-21):
  // it answers from the last rebuild and starts the next one in the background at once.
  advance(16_000)
  const stale = book.snapshots
  assert.equal(book.refresh(), stale)
  assert.equal(rebuilds, 1, 'no rebuild inside the read')
  assert.ok(book.rebuildTimer || book.rebuilding, 'a background rebuild is due at once')
  await settle(book)
  assert.equal(rebuilds, 2)
  assert.notEqual(book.snapshots, stale)
  assert.equal(book.marketPrices.get(btc.id).price, 102_000)
  // A stopped book schedules nothing.
  book.stop()
  advance(5_000)
  engine.publish([row(btc, 103_000)])
  book.refresh()
  assert.equal(book.rebuildTimer, null)
})

test('coverage counts from memory exactly like the former engine_latest query', async t => {
  const { engine, store, book, market, row, advance, now } = await fixture(t)
  const btc = market('BTC', 'USD'), eth = market('ETH', 'USD')
  const proven = 'c'.repeat(64), muted = 'd'.repeat(64)
  engine.publish([row(btc, 100_000), row(eth, 3_000)])
  for (const key of [peer, proven, muted]) book.ingest(key, [row(btc, 100_100), row(eth, 3_001)], false)
  store.writer.prepare('INSERT OR REPLACE INTO engine_standing VALUES (?,?,?,?)').run(proven, 5, now(), 1)
  store.writer.prepare('INSERT OR REPLACE INTO engine_standing VALUES (?,?,?,?)').run(muted, 5, now(), 1)
  store.writer.prepare('INSERT OR REPLACE INTO reporters(key,strikes,mutedUntil) VALUES (?,5,?)').run(muted, now() + 3_600_000)
  advance(120_000)
  engine.publish([row(btc, 100_200)])
  const old = store.writer.prepare(`SELECT market,count(*) AS n,max(l.reporter=?) AS own FROM engine_latest l
    LEFT JOIN reporters r ON r.key=l.reporter LEFT JOIN engine_standing s ON s.reporter=l.reporter
    WHERE srcTs>=? AND coalesce(r.mutedUntil,0)<=? AND coalesce(r.weight,1)>0
      AND (l.reporter=? OR s.agreements>=?) GROUP BY market`)
  for (const window of [60_000, 600_000]) {
    const own = engine.transport.publicKey, since = now() - window
    const expected = new Map(old.all(own, since, now(), own, 3).map(r => [r.market, book.localOnly(r.market) ? r.own : r.n]))
    assert.deepEqual(book.countCoverage(since, now()), expected, 'window ' + window)
  }
  assert.equal(book.coverage(btc.id, 600_000), 2, 'own + proven; the unproven and the muted peer do not count')
  assert.equal(book.coverage(btc.id, 60_000), 1, 'only the fresh own row')
})

test('a halt change makes a read start a background rebuild instead of rebuilding inside it', async t => {
  const { engine, book, market, row } = await fixture(t)
  engine.publish([row(market('BTC', 'USD'), 100_000)])
  book.maxStaleMs = 4000
  book.refreshed = -Infinity
  book.refresh()
  let rebuilds = 0
  const rank = engine.registry.rankMarkets.bind(engine.registry)
  engine.registry.rankMarkets = (...args) => { rebuilds++; return rank(...args) }
  engine.registry.haltRevision++
  book.refresh()
  assert.equal(rebuilds, 0, 'the read answers from the last rebuild')
  await settle(book)
  assert.equal(rebuilds, 1)
  assert.equal(book.haltRevision, engine.registry.haltRevision)
})

test('a halt change waits for the rebuild spacing instead of starting the next rebuild at once', async t => {
  const { engine, book, market, row } = await fixture(t)
  engine.publish([row(market('BTC', 'USD'), 100_000)])
  book.maxStaleMs = 4000
  book.refreshed = -Infinity
  book.refresh()
  await settle(book)
  // The last rebuild took 2 s of main thread: the next one may start 4 x 2 s after it, halt change or not.
  book.rebuildMs = 2000
  book.refreshed = Date.now()
  let rebuilds = 0
  const rank = engine.registry.rankMarkets.bind(engine.registry)
  engine.registry.rankMarkets = (...args) => { rebuilds++; return rank(...args) }
  engine.registry.haltRevision++
  book.refresh()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(rebuilds, 0, 'no back-to-back rebuild for a halt change')
  assert.ok(book.rebuildTimer, 'a spaced rebuild is scheduled')
  book.stop()
})

test('a paced publish yields between local batches and ingests every row', async t => {
  const { engine, store, book, market, now } = await fixture(t)
  const btc = market('BTC', 'USD')
  const rows = Array.from({ length: 650 }, (_, i) => [btc.id, String(100_000 + i), 1, String(100_000 + i), null, null,
    now() - 650 + i])
  let batches = 0, between = 0
  const batch = engine.obs.publishBatch.bind(engine.obs)
  engine.obs.publishBatch = (...args) => { batches++; setImmediate(() => between++); return batch(...args) }
  const { writer } = store
  const { file } = writer.prepare('PRAGMA database_list').get()
  const { page_size: pageSize } = writer.prepare('PRAGMA page_size').get()
  writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  const pending = engine.publishPaced(rows)
  assert.equal(batches, 1, 'only the first local batch runs at once')
  assert.equal(await pending, 1, 'one market: only its newest due row goes on the wire')
  assert.equal(batches, 2)
  assert.ok(between >= 1, 'other work ran between the batches')
  const frames = (statSync(file + '-wal').size - 32) / (pageSize + 24)
  assert.ok(frames <= 32, `650 local receipts wrote ${frames} WAL frames`)
  book.refresh()
  assert.equal(book.latest.get(btc.id).get(engine.transport.publicKey).price, '100649')
})

test('a derivatives response commits bounded batches and writes far fewer WAL frames than instruments', async t => {
  const { engine, store, now } = await fixture(t)
  const { writer } = store
  const instruments = Array.from({ length: 850 }, (_, i) => ({ symbol: 'PERP' + i, funding: 0.01, interest: i + 1 }))
  const venue = { id: 'test', instruments: new Set(), derivatives: [
    { url: 'https://test.invalid/derivatives', kind: 'fundingRate', field: 'funding' },
    { url: 'https://test.invalid/derivatives', kind: 'openInterest', field: 'interest' },
  ] }
  const [job] = derivativeJobs(venue, { get: async () => instruments }, now, engine.saveDerivative, store.transaction)
  const { file } = writer.prepare('PRAGMA database_list').get()
  const { page_size: pageSize } = writer.prepare('PRAGMA page_size').get()
  writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  await job.run()
  const frames = (statSync(file + '-wal').size - 32) / (pageSize + 24)
  assert.ok(frames <= 80, `850 derivatives wrote ${frames} WAL frames`)
  assert.equal(store.reader.prepare('SELECT count(*) n FROM engine_derivatives').get().n, 850)
  assert.equal(store.reader.prepare('SELECT count(*) n FROM engine_interest_history').get().n, 850)
})

test('admitting new peer markets rolls back all identities if one market write fails', async t => {
  const { engine, store } = await fixture(t)
  const { registry } = engine
  const { writer } = store
  const a = registry.registerToken('test', 'first', { symbol: 'GWONE' })
  const b = registry.registerToken('test', 'second', { symbol: 'GWTWO' })
  const venue = registry.venues.get('bitstamp')
  venue.symbolMap = { ...venue.symbolMap, GWONE: a.id, GWTWO: b.id }
  const first = 'cex:bitstamp:GWONE-EUR', second = 'cex:bitstamp:GWTWO-EUR'
  const rows = [[first], [second], [first], ['cex:bitstamp:UNKNOWN-USD']]
  writer.exec(`CREATE TEMP TRIGGER fail_market BEFORE INSERT ON engine_market_data WHEN new.market='${second}'
    BEGIN SELECT raise(ABORT,'blocked market'); END`)
  assert.throws(() => registry.acceptObservations(rows), /blocked market/)
  assert.equal(registry.markets.has(first), false)
  assert.equal(store.getMarket(first), undefined)
  writer.exec('DROP TRIGGER fail_market')
  assert.deepEqual(registry.acceptObservations(rows), [true, true, true, false])
  assert.ok(registry.markets.has(first))
  assert.ok(store.getMarket(second))
})
