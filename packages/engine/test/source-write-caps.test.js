import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { openStore } from '@gator/store'
import { migrations } from '../src/schema.js'
import { Registry } from '../src/registry/index.js'
import { cexSymbolBatch } from '../src/sources/cex-symbols.js'
import { derivativeSnapshots } from '../src/sources/derivative-snapshots.js'
import { packedLogQueue } from '../src/sources/evm-log-queue.js'
import { evmTrades } from '../src/sources/evm-trades.js'

const market = 'dex:eth:pool'
function setup(t, legacyPages = false) {
  const dir = mkdtempSync(join(tmpdir(), 'gator-source-writes-'))
  const clock = () => 1_790_000_000_000
  let store
  const open = () => {
    if (legacyPages) {
      const initial = openStore({ file: join(dir, 'gator.db'), migrations, clock })
      initial.close()
      legacyPages = false
    }
    store = openStore({ file: join(dir, 'gator.db'), migrations, segmented: true, clock })
    store.upsertMarket({ id: market, kind: 'dex', chain: 'eth', base: 'eth:one', quote: 'eth:two' })
    return { store }
  }
  const close = () => { store?.close(); store = undefined }
  t.after(() => { try { close() } finally { rmSync(dir, { force: true, recursive: true }) } })
  return { open, clock, close }
}

test('exchange catalogues commit compact first sightings with legacy deduplication and rollback', t => {
  const node = setup(t, true)
  let { store } = node.open()
  const now = node.clock()
  store.writer.prepare('INSERT INTO engine_cex_symbols VALUES (?,?,?)').run('fixture', 'OLD-USD', now - 1)
  const all = cexSymbolBatch(store, 'fixture')
  store.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  assert.throws(() => store.transaction(() => {
    const aborted = cexSymbolBatch(store, 'fixture')
    assert.equal(aborted.add('NEW-USD', now), true)
    aborted.save()
    throw Error('aborted')
  }), /aborted/)
  store.transaction(() => {
    assert.equal(all.add('OLD-USD', now), false)
    assert.equal(all.add('NEW-USD', now), true)
    for (let i = 0; i < 4096; i++) assert.equal(all.add('ASSET' + i + '-USD', now), true)
    all.save()
  })
  assert.ok(statSync(store.file + '-wal').size < 64 * 1024)
  node.close()
  ;({ store } = node.open())
  const restored = cexSymbolBatch(store, 'fixture')
  store.transaction(() => {
    assert.equal(restored.add('NEW-USD', now + 1), false)
    assert.equal(restored.add('ASSET4095-USD', now + 1), false)
    assert.equal(restored.add('NEXT-USD', now + 1), true)
    restored.save()
  })
})

test('exchange catalogue aliases restore before subsequent venue updates', t => {
  const node = setup(t)
  let { store } = node.open()
  const catalog = { chains: [], assets: [{ id: 'eth:native', symbol: 'ETH', name: 'Ether' }],
    exchanges: [{ id: 'fixture' }] }
  let registry = new Registry(store, catalog)
  const id = 'cex:fixture:ETH-USD', batch = cexSymbolBatch(store, 'fixture')
  store.transaction(() => {
    registry.cex('fixture', 'ETH', 'USD', 'ETHUSD', batch.alias)
    batch.save()
  })
  assert.equal(store.writer.prepare('SELECT symbol FROM engine_market_data WHERE market=?').get(id), undefined)
  node.close()
  ;({ store } = node.open())
  registry = new Registry(store, catalog)
  assert.equal(registry.markets.get(id).symbol, 'ETHUSD')
  registry.cex('fixture', 'ETH', 'USD', 'ETH-USD')
  store.flushObservations()
  node.close()
  ;({ store } = node.open())
  registry = new Registry(store, catalog)
  assert.equal(registry.markets.get(id).symbol, 'ETH-USD')
})

test('decoded EVM logs skip payload writes and the remaining queue commits with scan progress', t => {
  const node = setup(t, true)
  let { store } = node.open()
  let queue = packedLogQueue(store, 'eth')
  const { writer } = store
  writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  const rows = Array.from({ length: 128 }, (_, idx) => [1, idx, 1,
    JSON.stringify({ data: 'raw log '.repeat(96), idx })])
  store.transaction(() => {
    queue.append(rows)
    queue.advance(1)
    for (const log of queue.next([], () => [])) queue.done(log.block, log.idx, log.batch)
  })
  assert.equal(queue.head().block, 1)
  assert.equal(writer.prepare('SELECT block FROM engine_heads').get(), undefined)
  store.flushObservations()
  assert.equal(writer.prepare('SELECT count(*) AS n FROM engine_log_batches').get().n, 0)
  assert.equal(writer.prepare('SELECT block FROM engine_heads').get().block, 1)
  assert.ok(statSync(store.file + '-wal').size <= 16 * 1024)

  store.transaction(() => {
    queue.append([[2, 0, 1, '{}'], [2, 1, 1, '{}'], [2, 2, 1, '{}']])
    queue.advance(2)
    const [log] = queue.next([], () => [])
    queue.done(log.block, log.idx, log.batch)
  })
  writer.exec(`CREATE TEMP TRIGGER reject_head BEFORE INSERT ON engine_heads
    BEGIN SELECT RAISE(ABORT,'test scan rollback'); END`)
  assert.throws(() => store.flushObservations(), /test scan rollback/)
  assert.equal(writer.prepare('SELECT count(*) AS n FROM engine_log_batches').get().n, 0)
  assert.equal(writer.prepare('SELECT block FROM engine_heads').get().block, 1)
  assert.equal(queue.head().block, 2)
  writer.exec('DROP TRIGGER reject_head')
  store.flushObservations()
  const packed = writer.prepare('SELECT data FROM engine_log_batches').get().data
  assert.deepEqual(JSON.parse(gunzipSync(packed)), [[2, 1, 1, '{}'], [2, 2, 1, '{}']])
  const [log] = queue.next([], () => [])
  store.transaction(() => queue.done(log.block, log.idx, log.batch))
  node.close()
  ;({ store } = node.open())
  queue = packedLogQueue(store, 'eth')
  assert.equal(store.reader.prepare('SELECT block FROM engine_heads').get().block, 2)
  assert.deepEqual(queue.next([], () => []).map(row => [row.block, row.idx]), [[2, 2]])
})

test('packed EVM logs bound WAL writes and replay only unacknowledged entries', t => {
  const node = setup(t)
  let { store } = node.open()
  const chain = 'eth'
  let queue = packedLogQueue(store, chain)
  store.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  const logs = Array.from({ length: 1024 }, (_, i) => [10 + Math.floor(i / 64), i % 64, 1,
    JSON.stringify({ block: i, data: 'ab0123456789'.repeat(60) })])
  store.transaction(() => queue.append(logs))
  assert.ok(statSync(store.file + '-wal').size < 128 * 1024)
  const first = queue.next([], () => [])
  assert.equal(first.length, 64)
  assert.throws(() => store.transaction(() => {
    queue.done(first[0].block, first[0].idx, first[0].batch)
    throw Error('aborted')
  }), /aborted/)
  assert.equal(queue.size(1), 1024)
  store.transaction(() => {
    for (const row of first.slice(0, 60)) queue.done(row.block, row.idx, row.batch)
  })
  node.close()
  ;({ store } = node.open())
  queue = packedLogQueue(store, chain)
  assert.equal(queue.size(1), 964)
  assert.deepEqual(queue.next([], () => []).map(row => row.idx), [60, 61, 62, 63])
  assert.ok(statSync(store.file + '-wal').size < 128 * 1024)
})

test('EVM trades are immediately queryable and share a durable batch with log acknowledgements', t => {
  const node = setup(t)
  let { store } = node.open()
  const now = node.clock()
  const trades = evmTrades(store)
  const queue = packedLogQueue(store, 'eth')
  store.transaction(() => queue.append([[1, 1, 0, '{}']]))
  store.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  for (let i = 0; i < 256; i++) store.transaction(() => trades.save.run(market, 1, i, now, 5))
  store.transaction(() => trades.save.run(market, 1, 1, now, 200))
  assert.throws(() => store.transaction(() => {
    trades.save.run(market, 2, 0, now, 200)
    throw Error('aborted')
  }), /aborted/)
  assert.equal(store.reader.prepare('SELECT sum(baseVolume) AS v FROM engine_trades').get().v, 1280)
  assert.equal(store.reader.prepare('SELECT count(*) AS n FROM main.engine_trades').get().n, 0)
  const [log] = queue.next([], () => [])
  store.transaction(() => queue.done(log.block, log.idx, log.batch))
  store.flushObservations()
  assert.ok(statSync(store.file + '-wal').size < 96 * 1024)
  node.close()
  ;({ store } = node.open())
  assert.equal(store.reader.prepare('SELECT sum(baseVolume) AS v FROM engine_trades').get().v, 1280)
  assert.equal(packedLogQueue(store, 'eth').size(), 0)
})

test('derivative frames retain the latest funding, interest and source time through restart', t => {
  const node = setup(t)
  let { store } = node.open()
  const snapshots = derivativeSnapshots(store)
  const now = node.clock()
  store.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  for (let i = 0; i < 50; i++) {
    store.transaction(() => {
      for (let j = 0; j < 256; j++) snapshots.save('spot', 'PERP-' + j, i % 2 ? null : .01, i, now + i)
    })
    if (i % 5 === 4) store.flushObservations()
  }
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM engine_derivatives').get().n, 0)
  assert.ok(statSync(store.file + '-wal').size < 192 * 1024)
  const get = () => store.reader.prepare("SELECT * FROM engine_derivatives WHERE symbol='PERP-0'").get()
  assert.deepEqual([get().funding, get().openInterest, get().at], [.01, 49, now + 49])
  node.close()
  ;({ store } = node.open())
  const reopened = derivativeSnapshots(store)
  assert.deepEqual([get().funding, get().openInterest, get().at], [.01, 49, now + 49])
  store.transaction(() => reopened.expire(now + 50))
  assert.equal(get(), undefined)
  node.close()
  ;({ store } = node.open())
  derivativeSnapshots(store)
  assert.equal(get(), undefined)
})
