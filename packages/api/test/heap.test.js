import assert from 'node:assert/strict'
import test from 'node:test'
import { heapLimitMb } from '../src/heap.js'

const GB = 2 ** 30, base = { env: {}, execArgv: [], current: 4144 * 2 ** 20 }
test('large-RAM machines restart the daemon with a larger heap; a user choice always wins', () => {
  assert.equal(heapLimitMb({ ...base, ram: 128 * GB }), 12_288)
  assert.equal(heapLimitMb({ ...base, ram: 48 * GB }), 8_192)
  assert.equal(heapLimitMb({ ...base, ram: 16 * GB }), null)
  assert.equal(heapLimitMb({ ...base, ram: 128 * GB, execArgv: ['--max-old-space-size=6000'] }), null)
  assert.equal(heapLimitMb({ ...base, ram: 128 * GB, env: { NODE_OPTIONS: '--max-old-space-size=6000' } }), null)
  assert.equal(heapLimitMb({ ...base, ram: 128 * GB, env: { GATOR_HEAP_CHILD: '1' } }), null)
  assert.equal(heapLimitMb({ ...base, ram: 128 * GB, env: { GATOR_HEAP_MB: '0' } }), null)
  assert.equal(heapLimitMb({ ...base, ram: 16 * GB, env: { GATOR_HEAP_MB: '6144' } }), 6144)
  assert.equal(heapLimitMb({ ...base, ram: 128 * GB, current: 16_000 * 2 ** 20 }), null, 'never lowers a larger limit')
})
