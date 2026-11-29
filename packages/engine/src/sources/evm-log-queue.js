import { gzipSync, gunzipSync } from 'node:zlib'

const CHUNK = 128
const MAX_PACKED_LOGS = 8192
const queues = new WeakMap()
const logKey = (block, idx) => block + ':' + idx

// The scan commits a packed batch and its cursor together. Decoders acknowledge
// individual logs in memory after publishing. The next store flush persists the
// acknowledgements, so an interruption can repeat work but cannot skip it.
export function packedLogQueue(store, chain) {
  let database = queues.get(store.writer)
  if (!database) {
    const { writer, deferred, onRollback } = store
    writer.exec(`CREATE TABLE IF NOT EXISTS engine_log_batches (
      id INTEGER PRIMARY KEY, chain TEXT NOT NULL, data BLOB NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS engine_log_batches_chain ON engine_log_batches(chain,id);
    CREATE TABLE IF NOT EXISTS engine_log_batch_acks (
      id INTEGER PRIMARY KEY REFERENCES engine_log_batches(id) ON DELETE CASCADE, ack BLOB NOT NULL
    ) STRICT;`)
    const append = writer.prepare('INSERT INTO engine_log_batches(chain,data) VALUES (?,?)')
    const load = writer.prepare(`SELECT b.id,b.data,a.ack FROM engine_log_batches b
      LEFT JOIN engine_log_batch_acks a USING(id) WHERE b.chain=? ORDER BY b.id`)
    const forget = writer.prepare('DELETE FROM engine_log_batches WHERE id=?')
    const mark = writer.prepare(`INSERT INTO engine_log_batch_acks VALUES (?,?)
      ON CONFLICT(id) DO UPDATE SET ack=excluded.ack`)
    const pending = deferred.group('EVM log acknowledgements', batch => {
      if (batch.remaining) mark.run(batch.id, batch.ack)
      else forget.run(batch.id)
    })
    database = { append, load, pending, onRollback, chains: new Map() }
    queues.set(writer, database)
  }

  const { append, load, pending, onRollback, chains } = database
  if (chains.has(chain)) return chains.get(chain)
  const entries = new Map()
  const sizes = [0, 0]
  let chars = 0
  function addBatch(id, rows, ack) {
    ack ??= Buffer.alloc(Math.ceil(rows.length / 8))
    const batch = { id, ack, remaining: 0 }
    for (const [i, row] of rows.entries()) {
      if (ack[i >> 3] & (1 << (i % 8))) continue
      const [block, idx, creation, log] = row
      const key = logKey(block, idx)
      entries.set(key, { block, idx, creation, log, batch, i })
      sizes[creation]++
      chars += log.length
      batch.remaining++
      onRollback(() => { entries.delete(key); sizes[creation]--; chars -= log.length })
    }
  }
  for (const { id, data, ack } of load.iterate(chain)) {
    addBatch(id, JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 })), ack)
  }

  const queue = {
    size: creation => creation === undefined ? entries.size : sizes[creation] ?? 0,
    has: (block, idx) => entries.has(logKey(block, idx)),
    append(rows) {
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK)
        const { lastInsertRowid } = append.run(chain, gzipSync(JSON.stringify(chunk), { level: 1 }))
        addBatch(lastInsertRowid, chunk)
      }
    },
    room: () => ({ rows: MAX_PACKED_LOGS - entries.size, chars: 8 * 1024 ** 2 - chars }),
    next(legacy, legacyBlock) {
      let head
      for (const row of legacy) if (!head || row.creation > head.creation) head = row
      for (const row of entries.values()) {
        if (!head || row.creation > head.creation || row.creation === head.creation && row.block < head.block) head = row
      }
      if (!head) return legacy
      const rows = legacy[0]?.block === head.block ? legacy : legacyBlock(head.block)
      for (const row of entries.values()) if (row.block === head.block) rows.push(row)
      return rows.sort((a, b) => a.idx - b.idx)
    },
    done(block, idx, expected) {
      const key = logKey(block, idx), row = entries.get(key)
      if (row?.batch !== expected) return
      const { batch, i, creation } = row
      entries.delete(key)
      sizes[creation]--
      chars -= row.log.length
      const pos = i >> 3, bit = 1 << (i % 8)
      batch.ack[pos] |= bit
      batch.remaining--
      onRollback(() => {
        batch.ack[pos] &= ~bit
        batch.remaining++
        entries.set(key, row)
        sizes[creation]++
        chars += row.log.length
      })
      pending.set(batch.id, batch)
    },
  }
  chains.set(chain, queue)
  return queue
}
