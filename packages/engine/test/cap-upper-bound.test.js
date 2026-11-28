import assert from 'node:assert/strict'
import test from 'node:test'
import { totalCapCheck, TOTAL_CAP_VOLUME_MULTIPLE } from '../src/aggregate/index.js'

test('a cap on total minus burn (only an upper bound) must pass the volume check like a total-supply cap', () => {
  // 11-29: BSC ACE, 3.9e22 tokens minted, price 0.063, volume 11 M -> cap 2.5e21 ranked above BTC.
  const ace = { supply: 3.946e22, totalSupply: 3.946e22, supplyUpperBound: true }
  assert.equal(totalCapCheck(ace, 0.063 * ace.supply, 11e6), null)
  const small = { supply: 1e6, totalSupply: 1e6, supplyUpperBound: true }
  assert.equal(totalCapCheck(small, 1e6, 1e6 / TOTAL_CAP_VOLUME_MULTIPLE), 1e6)
  // A stablecoin cap is its supply at about $1: the price cannot inflate it.
  assert.equal(totalCapCheck({ ...ace, stable: true }, ace.supply, 1), ace.supply)
  // A measured circulating supply (issuer, chain-circulating) keeps its cap whatever the volume.
  const measured = { supply: 1e11, totalSupply: 1e11 }
  assert.equal(totalCapCheck(measured, 1e11, 1), 1e11)
})
