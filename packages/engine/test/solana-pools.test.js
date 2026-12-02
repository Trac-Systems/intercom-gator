import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchSolana } from '../src/sources/solana.js'
import { Registry } from '../src/registry/index.js'
import { migrations } from '../src/schema.js'
import { openStore } from './store-fixture.js'

const WSOL = 'So11111111111111111111111111111111111111112' // gitleaks:allow (public wrapped-SOL mint)
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' // gitleaks:allow (public USDC mint)

test('a wrapped-SOL pool prices native SOL in USDC, whichever side the directory lists first', async t => {
  const store = openStore({ file: ':memory:', migrations })
  t.after(() => store.close())
  const registry = new Registry(store, {
    assets: [{ id: 'solana:native', symbol: 'SOL', name: 'Solana', rank: 5 },
      { id: 'solana:' + USDC, symbol: 'USDC', name: 'USD Coin', rank: 6, stable: true }],
    chains: [{ id: 'solana', family: 'solana', quotes: [WSOL, USDC] }], exchanges: [],
  })
  const rows = []
  const pool = (id, a, b, price) => ({ id, mintA: { address: a, symbol: '' }, mintB: { address: b, symbol: '' }, price })
  const json = { data: { data: [pool('P1' + 'a'.repeat(40), WSOL, USDC, 74.47), pool('P2' + 'b'.repeat(40), USDC, WSOL, 1 / 74.47)] } }
  await fetchSolana({ source: { id: 'raydium', url: 'https://pools.invalid', rpm: 60 }, http: { get: async () => json },
    registry, publish: r => rows.push(...r), discover: () => {}, clock: () => 1, chain: 'solana' })
  assert.equal(rows.length, 2)
  for (const [id, price] of rows) {
    assert.equal(registry.markets.get(id).base, 'solana:native')
    assert.ok(Math.abs(Number(price) - 74.47) < 1e-6, id + ' priced ' + price)
  }
})

test('a passive directory walk skips new pools below the depth floor and keeps known and hinted ones', async t => {
  const store = openStore({ file: ':memory:', migrations })
  t.after(() => store.close())
  const registry = new Registry(store, {
    assets: [{ id: 'solana:native', symbol: 'SOL', name: 'Solana', rank: 5 },
      { id: 'solana:' + USDC, symbol: 'USDC', name: 'USD Coin', rank: 6, stable: true }],
    chains: [{ id: 'solana', family: 'solana', quotes: [WSOL, USDC] }], exchanges: [],
  })
  const TOKEN = 'T' + 'c'.repeat(42), OTHER = 'T' + 'd'.repeat(42)
  const pool = (id, a, b, tvl) => ({ id, mintA: { address: a, symbol: '' }, mintB: { address: b, symbol: '' }, price: 2, tvl })
  const walk = async (pools, fromHint = false) => {
    const rows = []
    await fetchSolana({ source: { id: 'raydium', url: 'https://pools.invalid', rpm: 60 }, http: { get: async () => ({ data: { data: pools } }) },
      registry, publish: r => rows.push(...r), discover: () => {}, clock: () => 1, chain: 'solana', fromHint })
    return rows.map(r => r[0])
  }
  const dust = 'P3' + 'e'.repeat(40), deep = 'P4' + 'f'.repeat(40), unknown = 'P5' + 'g'.repeat(40), hinted = 'P6' + 'h'.repeat(40)
  const empty = 'P7' + 'i'.repeat(40)
  const listed = await walk([pool(dust, TOKEN, USDC, 12), pool(empty, OTHER, USDC, 0), pool(deep, TOKEN, USDC, 25_000), pool(unknown, OTHER, USDC, undefined)])
  assert.ok(!registry.markets.has('dex:solana:' + dust), 'dust pool registered')
  assert.ok(!registry.markets.has('dex:solana:' + empty), 'empty pool registered')
  assert.deepEqual(listed.sort(), ['dex:solana:' + deep, 'dex:solana:' + unknown].sort())
  // A known pool keeps its prices even when its depth later drops below the floor.
  assert.deepEqual(await walk([pool(deep, TOKEN, USDC, 50)]), ['dex:solana:' + deep])
  // A pool looked up for a specific token is registered whatever its depth.
  assert.deepEqual(await walk([pool(hinted, OTHER, USDC, 5)], true), ['dex:solana:' + hinted])
})
