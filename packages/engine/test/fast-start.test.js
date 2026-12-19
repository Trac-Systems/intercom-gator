import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Session } from 'node:inspector/promises'

const count = 200_000
const now = 1_790_000_040_000
const at = now - 2 * 86_400_000
const asset = i => 'ethereum:0x' + (i + 65_536).toString(16).padStart(40, '0')
const price = i => String(i % 97 + 1)

function bucket(id) {
  let hash = 2166136261
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619)
  return hash & 255
}

function fixture(file) {
  const writer = new DatabaseSync(file)
  // Fixture construction uses a disposable database before the measured daemon opens it.
  writer.exec('PRAGMA journal_mode=OFF; PRAGMA cache_size=-262144; PRAGMA temp_store=MEMORY; PRAGMA synchronous=OFF')
  try {
    seed(writer)
  } finally { writer.close() }
}

function seed(writer) {
  const pack = writer.prepare('INSERT INTO store_price_packs VALUES (?,?,?)')
  const candle = writer.prepare('INSERT INTO store_candle_batches(data,tf,firstBucket,lastBucket) VALUES (?,?,?,?)')
  const buckets = Array.from({ length: 256 }, () => [])
  const ts = at - at % 3_600_000
  for (let i = 0; i < count; i++) {
    const id = asset(i)
    buckets[bucket(id)].push([id, price(i), at, null, null, null, i, null, null, 'red', 0, 0,
      Math.log1p(i), null, null])
  }
  writer.exec('BEGIN')
  writer.exec(`
    CREATE TEMP TABLE fixture AS
      WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<${count - 1})
      SELECT i,'ethereum:0x'||printf('%040x',i+65536) AS id FROM n;
    INSERT INTO assets(id,chain,address,name,symbol)
      SELECT id,'ethereum',substr(id,10),'Fixture '||i,'F'||i FROM fixture;
    INSERT INTO markets(id,kind,chain,exchange,base,quote)
      SELECT 'dex:ethereum:'||substr(id,10),'dex','ethereum','fixture',id,'fiat:USD' FROM fixture;
    INSERT INTO store_market_list(asset,firstSeen,lastObserved,visibility,staleSince)
      SELECT id,${at},${at},'stale',${at + 3_600_000} FROM fixture;
    INSERT INTO engine_market_data(market,fromHint)
      SELECT 'dex:ethereum:'||substr(id,10),1 FROM fixture WHERE i=${count - 1};
    DROP TABLE fixture;
  `)
  for (const [k, rows] of buckets.entries()) {
    for (let i = 0; i < rows.length; i += 512) pack.run(k, i / 512, gzipSync(JSON.stringify(rows.slice(i, i + 512))))
  }
  for (let i = 0; i < 80_000; i += 4096) {
    const rows = []
    for (let j = i; j < Math.min(80_000, i + 4096); j++) {
      const p = price(j)
      rows.push({ asset: asset(j), tf: '1h', ts, open: p, high: p, low: p, close: p,
        samples: 1, firstTs: at, firstId: j, lastTs: at, lastId: j })
    }
    candle.run(gzipSync(JSON.stringify(rows)), '1h', ts, ts)
  }
  writer.exec('COMMIT')
}

test('large restart yields, serves persisted prices, and reproduces the v0.1.59 price book', { timeout: 240_000 }, async t => {
  const checkout = process.env.GATOR_FASTSTART_CHECKOUT
  const load = path => import(checkout ? pathToFileURL(resolve(checkout, path)).href : new URL('../../../' + path, import.meta.url))
  const [{ openStore, openStoreAsync }, { Engine, migrations }, { loadBundle }] = await Promise.all([
    load('packages/store/src/index.js'), load('packages/engine/src/index.js'), load('packages/bundle/src/index.js'),
  ])
  const baseline = !openStoreAsync
  const dir = mkdtempSync(join(tmpdir(), 'gator-fast-start-'))
  const clock = () => now, file = join(dir, 'gator.db')
  const options = { file, migrations, segmented: true, profile: 'large', clock }
  let store, engine, measuring = true
  let phase = { max: 0, second: 0 }
  const heartbeat = async () => {
    while (measuring) {
      const began = performance.now()
      await setImmediate()
      const gap = performance.now() - began
      if (gap > phase.max) [phase.second, phase.max] = [phase.max, gap]
      else phase.second = Math.max(phase.second, gap)
    }
  }
  // A failed bound names the functions that held the thread, so a slow platform's cause shows in the CI log.
  const session = new Session()
  session.connect()
  await session.post('Profiler.enable')
  const heaviest = profile => {
    const self = new Map(), interval = (profile.endTime - profile.startTime) / Math.max(1, profile.samples.length)
    const parent = new Map(), byId = new Map(profile.nodes.map(node => [node.id, node]))
    for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
    const frame = ({ functionName, url, lineNumber }) =>
      (functionName || '(anonymous)') + ' ' + url.split('/').slice(-2).join('/') + ':' + (lineNumber + 1)
    for (const node of profile.nodes) {
      const { functionName, url } = node.callFrame
      if (!node.hitCount || functionName === '(idle)' || functionName === '(program)') continue
      // Native calls (SQLite statements, file writes) are named by their JavaScript caller.
      let key = frame(node.callFrame), caller = node
      while (!url && (caller = byId.get(parent.get(caller.id))) && !caller.callFrame.url) {}
      if (!url && caller) key += ' <- ' + frame(caller.callFrame)
      self.set(key, (self.get(key) ?? 0) + node.hitCount * interval / 1000)
    }
    return [...self].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([key, ms]) => Math.round(ms) + ' ms ' + key).join('; ')
  }
  // openTurn: the synchronous SQLite open (unchanged from v0.1.59) is one turn; every other turn stays bounded.
  // Windows runners can spend tens of seconds in that first statement.
  let openMs = 0
  const timed = async (label, run, { openTurn = false } = {}) => {
    phase = { max: 0, second: 0 }
    await session.post('Profiler.start')
    const start = performance.now()
    let result
    try {
      result = await run()
      await setImmediate()
    } finally {
      var { profile } = await session.post('Profiler.stop')
    }
    const elapsed = performance.now() - start
    const bounded = openTurn ? phase.second : phase.max
    if (openTurn) openMs = phase.max
    t.diagnostic(label + ' ' + Math.round(elapsed) + ' ms, longest turn ' + Math.round(phase.max) + ' ms' +
      (openTurn ? ', longest after the open ' + Math.round(bounded) + ' ms' : ''))
    // The old start kept one turn for the whole phase. Slow CI runners stretch single SQLite statements, so the bound is
    // about one second, or at most half of a long phase, and never more than 2.5 s.
    if (!baseline && bounded >= Math.min(2500, Math.max(1100, 0.5 * elapsed))) {
      assert.fail(label + ' blocked for ' + Math.round(bounded) + ' ms; heaviest: ' + heaviest(profile))
    }
    return result
  }

  try {
    store = openStore(options)
    store.close()
    store = null
    fixture(file)
    const transport = Object.assign(new EventEmitter(), {
      publicKey: 'a'.repeat(64), join: async () => true, leave: async () => {}, channels: () => [], peerCount: () => 0,
    })
    const bundle = loadBundle()
    let upstreamCalls = 0
    const pulse = heartbeat()
    try {
      const start = performance.now()
      await timed('store recovery', async () => { store = await (openStoreAsync ?? openStore)(options) }, { openTurn: true })
      await timed('registry and jobs', async () => {
        const args = { store, bundle, transport, clock, readStaleMs: 4000, backgroundJobs: [],
          patches: { patchFeed: false }, rpcConfig: { bundleDigest: 'a'.repeat(64),
            fetch: () => { upstreamCalls++; assert.fail('startup must use only fixture data') } } }
        engine = baseline ? new Engine(args) : await Engine.create(args)
      })
      // One local observation distinguishes the fresh book from the persisted fallback.
      engine.book.ingest(transport.publicKey, [['dex:ethereum:' + asset(0).slice(9), '125', null, null, null, null, now]], true)
      await timed('engine start', () => engine.start())
      if (!baseline) {
        // The budget leaves out the synchronous open turn, which v0.1.59 had too.
        const spent = performance.now() - start - openMs
        assert.ok(spent < 25_000, 'start exceeded its wall-clock budget: ' + Math.round(spent) + ' ms after the open')
        assert.equal(engine.book.snapshots.size, 0)
        assert.equal(engine.book.refresh().get(asset(0)).price, 1)
        assert.equal(engine.asset(asset(0)).price, 1)
      }
      await timed('first background rebuild', async () => {
        while (engine.book.refreshed === -Infinity || engine.book.rebuilding) {
          if (engine.book.rebuildError) throw engine.book.rebuildError
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      })
    } finally { measuring = false; await pulse }

    assert.equal(engine.registry.markets.size, count)
    assert.ok(engine.book.snapshots.size >= count)
    assert.equal(engine.book.snapshots.get(asset(0)).price, 125)
    assert.equal(upstreamCalls, 0)
    if (!baseline) {
      await engine.nameRecovery
      const route = store.writer.prepare('SELECT publicOnly FROM engine_names WHERE asset=?')
      assert.equal(route.get(asset(0)).publicOnly, 0)
      assert.equal(route.get(asset(count - 1)).publicOnly, 1)
    }
    const digest = createHash('sha256')
    for (let i = 0; i < count; i++) {
      const row = engine.book.snapshots.get(asset(i))
      assert.ok(row, 'missing snapshot for ' + asset(i))
      const { price, at, volume24h, marketCap, fdv, change1h, change24h, change7d, trust, agents, exchanges, visibility } = row
      digest.update(JSON.stringify([price, at, volume24h, marketCap, fdv, change1h, change24h, change7d, trust, agents, exchanges, visibility]))
    }
    const hash = digest.digest('hex')
    if (baseline) t.diagnostic('v0.1.59 snapshot digest ' + hash)
    assert.equal(hash, 'a261abbafd3f8d70e41fb56d1d01c3d0e9fb98e98a824d82b7fe88b76fdf0c2f')
    assert.equal(store.candles({ asset: asset(79_999), tf: '1h', from: at - 3_600_000, to: now })[0].close, price(79_999))
  } finally {
    try { await engine?.stop(); store?.close() }
    finally { session.disconnect(); rmSync(dir, { recursive: true, force: true }) }
  }
})
