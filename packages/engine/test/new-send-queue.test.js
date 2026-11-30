import test from 'node:test'
import assert from 'node:assert/strict'
import { Engine, NEW_QUEUE_MAX } from '../src/index.js'

// 11-30 profile: a page of new Solana pools mined 16-bit proof of work for each gator/new record in one loop
// (2.7 s of a 6 s stall). A burst now sends its first record at once and one more per event-loop turn.
test('a burst of gator/new records is sent one per event-loop turn, in order and bounded', async () => {
  const sent = []
  const engine = Object.create(Engine.prototype)
  engine.transport = { send: (channel, msg) => { sent.push([channel, msg.n]); return true } }
  for (let n = 0; n < 5; n++) engine.queueNew({ n })
  assert.deepEqual(sent, [['gator/new', 0]])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sent.length, 2)
  await engine.newSent()
  assert.deepEqual(sent.map(([, n]) => n), [0, 1, 2, 3, 4])
  sent.length = 0
  for (let n = 0; n < NEW_QUEUE_MAX + 10; n++) engine.queueNew({ n })
  await engine.newSent()
  assert.equal(sent.length, NEW_QUEUE_MAX + 1)
  assert.equal(sent[1][1], 10) // the oldest queued records (1-9) were dropped
})
