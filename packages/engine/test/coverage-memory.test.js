import assert from 'node:assert/strict'
import test from 'node:test'
import { DexCoverage, PLAN_CHUNK, PLAN_ROWS_TTL } from '../src/coverage/dex.js'
import { ReporterSlice } from '../src/coverage/split.js'
import { migrations } from '../src/schema.js'
import { openStore } from './store-fixture.js'

const MiB = 1024 ** 2
const HEAP_LIMIT = 64 * MiB
const venues = [
  ['solana', 'raydium', 'raydium'], ['solana', 'orca', 'orca'], ['solana', 'meteora', 'meteora'], ['eth', 'state', null],
]

test('400,000 pools keep coverage heap bounded over cold reads and two full refreshes', async t => {
  const store = openStore({ file: ':memory:', profile: 'large', migrations, segmented: true })
  let coverage
  t.after(async () => {
    try { await coverage?.stop?.() } finally { store.close() }
  })
  store.writer.exec(`
    BEGIN;
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<299999)
    INSERT INTO pools(chain,pool,dex,kind,token0,token1,firstSeen,liquidity)
    SELECT 'solana',printf('%044d',i),CASE i%3 WHEN 0 THEN 'raydium' WHEN 1 THEN 'orca' ELSE 'meteora' END,
      'solana','solana:base','solana:quote',1,i%997 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<99999)
    INSERT INTO pools(chain,pool,dex,kind,token0,token1,firstSeen,liquidity)
    SELECT 'eth',printf('0x%040x',i),'uniswap','v2','eth:base','eth:quote',1,i%997 FROM n;
    INSERT INTO markets(id,kind,exchange,chain,base,quote)
    SELECT 'dex:'||chain||':'||pool,'dex',dex,chain,token0,token1 FROM pools;
    INSERT INTO engine_market_data(market,fromHint) SELECT id,1 FROM markets;
    INSERT INTO engine_pool_parameters(chain,pool,spacing,stable)
    SELECT chain,pool,60,0 FROM pools WHERE chain='eth';
    COMMIT;
  `)
  let now = Date.UTC(2026, 10, 19)
  coverage = new DexCoverage({ store, clock: () => now, profile: 'large', scheduler: {}, book: { coverage: () => 0 } })
  const roster = new ReporterSlice('own', ['a', 'b', 'c', 'd', 'e', 'f'])
  coverage.members = () => roster

  const baseline = process.memoryUsage().heapUsed
  let peak = baseline
  const sample = () => { peak = Math.max(peak, process.memoryUsage().heapUsed) }
  // Sample synchronous allocation as well as work between event-loop turns.
  for (const name of ['poolPage', 'dexPoolPage']) {
    const statement = coverage[name]
    if (statement) coverage[name] = { all(...args) { const result = statement.all(...args); sample(); return result } }
  }
  for (const name of ['pools', 'dexPools']) {
    const statement = coverage[name]
    if (statement) coverage[name] = { *iterate(...args) {
      let n = 0
      for (const row of statement.iterate(...args)) {
        if (++n % PLAN_CHUNK === 0) sample()
        yield row
      }
    } }
  }
  const timer = setInterval(sample, 5)
  const mismatches = []
  async function read(chain, lane, dex) {
    const count = await coverage.readPage(chain, lane, p => dex ? p.dex === dex : p.kind === 'v2', 32, rows => {
      sample()
      for (const p of rows) {
        if (p.chain !== chain || p.dex !== (dex ?? 'uniswap')) mismatches.push([lane, dex, p.dex])
        assert.equal(p.id, 'dex:' + chain + ':' + p.pool)
        assert.equal(p.base, p.token0)
        assert.equal(p.quote, p.token1)
        assert.equal(p.fromHint, 1)
        if (!dex) assert.equal(p.spacing, 60)
      }
    }, dex)
    assert.equal(count, 32)
    sample()
  }
  try {
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const venue of venues) await read(...venue)
      await Promise.all([...coverage.plans.values()].map(({ loading }) => loading))
      sample()
      now += PLAN_ROWS_TTL
    }
    // Two venues using the same lane must get their own plan and rotation.
    await read('solana', 'shared', 'raydium')
    await read('solana', 'shared', 'orca')
    await read('solana', 'shared', 'raydium')
    await Promise.all([...coverage.plans.values()].map(({ loading }) => loading))
    sample()
  } finally {
    clearInterval(timer)
  }
  const growth = (peak - baseline) / MiB
  t.diagnostic(`V8 heap baseline ${(baseline / MiB).toFixed(1)} MiB, peak ${(peak / MiB).toFixed(1)} MiB, growth ${growth.toFixed(1)} MiB`)
  assert.ok(peak - baseline < HEAP_LIMIT, `V8 heap grew ${growth.toFixed(1)} MiB (limit ${HEAP_LIMIT / MiB} MiB)`)
  assert.deepEqual(mismatches, [], 'each venue reads only its own plan')
  assert.equal(store.getSetting('dex-coverage/solana/shared/raydium').turn, 2)
  assert.equal(store.getSetting('dex-coverage/solana/shared/orca').turn, 1)
})
