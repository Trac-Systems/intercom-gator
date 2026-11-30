import { gzipSync, gunzipSync } from 'node:zlib'

const CHUNK = 128
const MAX_PACKED_LOGS = 8192
const queues = new WeakMap()
const logKey = (block, idx) => block + ':' + idx
const acknowledged = (ack, i) => ack[i >> 3] & (1 << (i % 8))

// Publish before acknowledging. The durable flush advances scan cursors, saves
// pending trades, and writes only batches that still have work to decode.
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
    const persisted = new Map()
    const pending = deferred.group('EVM log batches', batch => {
      if (batch.id == null) {
        const rows = batch.rows.filter((_, i) => !acknowledged(batch.ack, i))
        const { chain } = batch
        batch.id = append.run(chain, gzipSync(JSON.stringify(rows), { level: 1 })).lastInsertRowid
        persisted.set(batch, rows)
        onRollback(() => { batch.id = null; persisted.delete(batch) })
      } else if (batch.remaining) mark.run(batch.id, batch.ack)
      else forget.run(batch.id)
    }, () => {
      for (const [batch, rows] of persisted) batch.reindex(rows)
      persisted.clear()
    })
    const head = writer.prepare('INSERT OR REPLACE INTO engine_heads VALUES (?,?)')
    const track = writer.prepare('INSERT OR REPLACE INTO engine_pool_scans VALUES (?,?,?,?)')
    const heads = deferred.group('EVM creation scan progress', ({ chain, block }) => head.run(chain, block))
    const scans = deferred.group('EVM pool scan progress', ({ chain, pool, scanned, polled }) =>
      track.run(chain, pool, scanned, polled))
    database = { load, pending, heads, scans, onRollback, chains: new Map() }
    queues.set(writer, database)
  }

  const { load, pending, heads, scans, onRollback, chains } = database
  if (chains.has(chain)) return chains.get(chain)
  const entries = new Map()
  const sizes = [0, 0]
  let chars = 0
  function addBatch(id, rows, ack) {
    ack ??= Buffer.alloc(Math.ceil(rows.length / 8))
    const batch = {
      id, chain, rows: id == null ? rows : null, ack, remaining: 0,
      reindex(saved) {
        batch.rows = null
        batch.ack = Buffer.alloc(Math.ceil(saved.length / 8))
        for (const [i, [block, idx]] of saved.entries()) entries.get(logKey(block, idx)).i = i
      },
    }
    for (const [i, row] of rows.entries()) {
      if (acknowledged(ack, i)) continue
      const [block, idx, creation, log] = row
      const key = logKey(block, idx)
      entries.set(key, { block, idx, creation, log, batch, i })
      sizes[creation]++
      chars += log.length
      batch.remaining++
      onRollback(() => { entries.delete(key); sizes[creation]--; chars -= log.length })
    }
    return batch
  }
  for (const { id, data, ack } of load.iterate(chain)) {
    addBatch(id, JSON.parse(gunzipSync(data, { maxOutputLength: 16 * 1024 ** 2 })), ack)
  }

  const queue = {
    size: creation => creation === undefined ? entries.size : sizes[creation] ?? 0,
    has: (block, idx) => entries.has(logKey(block, idx)),
    head: () => heads.get(chain),
    advance: block => heads.set(chain, { chain, block }),
    scan: pool => scans.get(chain + ':' + pool),
    track: (pool, scanned, polled) => scans.set(chain + ':' + pool, { chain, pool, scanned, polled }),
    append(rows) {
      for (let i = 0; i < rows.length; i += CHUNK) {
        const batch = addBatch(null, rows.slice(i, i + CHUNK))
        pending.set(batch, batch)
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
      if (batch.id == null && !batch.remaining) pending.delete(batch)
      else pending.set(batch, batch)
    },
  }
  chains.set(chain, queue)
  return queue
}
