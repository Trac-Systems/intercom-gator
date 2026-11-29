import { createHash } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'

const KEEP = 6 * 3_600_000
const MAX_HOT = 32_768
const MAX_PENDING = 65_536
const KEY_BYTES = 16, ENTRY_BYTES = KEY_BYTES + 8
const memos = new WeakMap()

export const seedMemoKey = probe => createHash('sha256').update(probe).digest().subarray(0, KEY_BYTES).toString('base64url')

function bloom(filter, key, add) {
  const step = key.readUInt32LE(4) | 1
  let part = key.readUInt32LE(0)
  for (let i = 0; i < 4; i++) {
    const bit = (part >>> 0) % (filter.length * 8)
    const byte = bit >>> 3, mask = 1 << (bit & 7)
    if (add) filter[byte] |= mask
    else if (!(filter[byte] & mask)) return false
    part += step
  }
  return true
}

// A seed page usually records hundreds of unique probes with the same retry time.
// Store each flush as a compact batch. A bounded hot cache and per-batch filters
// keep exact lookups available without recreating the per-probe write workload.
export function seedMemo(store) {
  if (!store.deferred) return
  if (memos.has(store.writer)) return memos.get(store.writer)
  const { writer, deferred, onRollback } = store
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_seed_memo_frames (
    id INTEGER PRIMARY KEY, chain TEXT NOT NULL, keepUntil INTEGER NOT NULL, firstRetry INTEGER NOT NULL,
    lastRetry INTEGER NOT NULL, filter BLOB NOT NULL, payload BLOB NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS engine_seed_memo_expiry ON engine_seed_memo_frames(keepUntil);`)
  const append = writer.prepare(`INSERT INTO engine_seed_memo_frames(chain,keepUntil,firstRetry,lastRetry,filter,payload)
    VALUES (?,?,?,?,?,?)`)
  const read = writer.prepare('SELECT payload FROM engine_seed_memo_frames WHERE id=?')
  const removeOld = writer.prepare('DELETE FROM engine_seed_memo_frames WHERE keepUntil<=?')
  const all = new Map(), buffered = new Map(), hot = new Map()
  let committed, cutoff = 0, pending = 0

  function add(frame) {
    let list = all.get(frame.chain)
    if (!list) all.set(frame.chain, list = [])
    list.push(frame)
  }
  const loadFrames = writer.prepare('SELECT id,chain,keepUntil,firstRetry,lastRetry,filter FROM engine_seed_memo_frames ORDER BY id')
  for (const row of loadFrames.iterate())
    add({ ...row, filter: Buffer.from(row.filter) })

  function remember(chain, key, retryAt) {
    const id = chain + ':' + key
    hot.delete(id)
    hot.set(id, retryAt)
    if (hot.size > MAX_HOT) hot.delete(hot.keys().next().value)
  }
  function unzip(frame) {
    const payload = read.get(frame.id)?.payload
    return payload ? gunzipSync(payload, { maxOutputLength: 8 * 1024 ** 2 }) : Buffer.alloc(0)
  }
  const flush = deferred.group('seed memo', () => {
    cutoff = 0
    committed = []
    for (const [chain, rows] of buffered) {
      let firstRetry = Infinity, lastRetry = 0, latest = 0, offset = 0
      const filter = Buffer.alloc(Math.max(16, Math.ceil(rows.size * 1.5)))
      const data = Buffer.allocUnsafe(rows.size * ENTRY_BYTES)
      for (const [key, { at, retryAt }] of rows) {
        const hash = Buffer.from(key, 'base64url')
        bloom(filter, hash, true)
        hash.copy(data, offset)
        data.writeDoubleLE(retryAt, offset + KEY_BYTES)
        offset += ENTRY_BYTES
        firstRetry = Math.min(firstRetry, retryAt)
        lastRetry = Math.max(lastRetry, retryAt)
        latest = Math.max(latest, at)
      }
      const keepUntil = Math.max(latest + KEEP, lastRetry)
      const id = append.run(chain, keepUntil, firstRetry, lastRetry, filter, gzipSync(data, { level: 1 })).lastInsertRowid
      committed.push({ id, chain, keepUntil, firstRetry, lastRetry, filter })
      cutoff = Math.max(cutoff, latest)
    }
    removeOld.run(cutoff)
  }, () => {
    for (const frame of committed) add(frame)
    for (const [chain, list] of all) {
      const retained = list.filter(frame => frame.keepUntil > cutoff)
      if (retained.length) all.set(chain, retained)
      else all.delete(chain)
    }
    for (const [chain, rows] of buffered) for (const [key, { retryAt }] of rows) remember(chain, key, retryAt)
    committed = undefined
    buffered.clear()
    pending = 0
  })

  const memo = {
    record(chain, key, at, retryAt) {
      let rows = buffered.get(chain)
      const old = rows?.get(key)
      if (!old && pending >= MAX_PENDING) return false
      if (!rows) buffered.set(chain, rows = new Map())
      rows.set(key, { at, retryAt })
      if (!old) pending++
      onRollback(() => {
        if (old) rows.set(key, old)
        else { pending--; rows.delete(key); if (!rows.size) buffered.delete(chain) }
      })
      if (!flush.get(1)) flush.set(1, true)
      return true
    },
    retryAt(chain, key, now) {
      const current = buffered.get(chain)?.get(key)?.retryAt ?? hot.get(chain + ':' + key)
      if (current !== undefined) return current
      const hash = Buffer.from(key, 'base64url'), frames = all.get(chain) ?? []
      for (let i = frames.length - 1; i >= 0; i--) {
        const frame = frames[i]
        if (frame.keepUntil <= now || !bloom(frame.filter, hash, false)) continue
        const data = unzip(frame)
        for (let offset = 0; offset < data.length; offset += ENTRY_BYTES) {
          if (!data.subarray(offset, offset + KEY_BYTES).equals(hash)) continue
          const retryAt = data.readDoubleLE(offset + KEY_BYTES)
          remember(chain, key, retryAt)
          return retryAt
        }
      }
    },
    nextRetry(chain, now) {
      let next = Infinity
      for (const { retryAt } of buffered.get(chain)?.values() ?? []) if (retryAt > now) next = Math.min(next, retryAt)
      for (const frame of all.get(chain) ?? []) {
        if (frame.lastRetry <= now || frame.firstRetry >= next) continue
        if (frame.firstRetry > now) next = frame.firstRetry
        else {
          const data = unzip(frame)
          for (let offset = KEY_BYTES; offset < data.length; offset += ENTRY_BYTES) {
            const retryAt = data.readDoubleLE(offset)
            if (retryAt > now) next = Math.min(next, retryAt)
          }
        }
      }
      return Number.isFinite(next) ? next : 0
    },
  }
  memos.set(writer, memo)
  return memo
}
