import { gzipSync, gunzipSync } from 'node:zlib'

const MAX_ROWS = 32_768
const COMPACT_MS = 180_000
const projections = new WeakMap()

export function derivativeSnapshots(store) {
  const { writer, reader, deferred, onRollback } = store
  const existing = projections.get(writer)
  if (existing) return existing
  const save = writer.prepare(`INSERT INTO engine_derivatives VALUES (?,?,?,?,?)
    ON CONFLICT(exchange,symbol) DO UPDATE SET funding=coalesce(excluded.funding,funding),
    openInterest=coalesce(excluded.openInterest,openInterest),at=excluded.at
    WHERE (funding,openInterest,at) IS NOT
      (coalesce(excluded.funding,funding),coalesce(excluded.openInterest,openInterest),excluded.at)`)
  const expire = writer.prepare('DELETE FROM engine_derivatives WHERE at<?')
  if (!deferred) return { save: (...row) => save.run(...row), expire: before => expire.run(before) }

  writer.exec(`CREATE TABLE IF NOT EXISTS engine_derivative_batches (
    id INTEGER PRIMARY KEY, data BLOB NOT NULL
  ) STRICT;`)
  reader.exec(`ATTACH DATABASE ':memory:' AS derivative_buffer;
    CREATE TABLE derivative_buffer.snapshots (
      exchange TEXT NOT NULL, symbol TEXT NOT NULL, funding REAL, openInterest REAL, at INTEGER,
      PRIMARY KEY(exchange,symbol)
    ) STRICT, WITHOUT ROWID;
    CREATE TEMP VIEW engine_derivatives AS SELECT d.* FROM main.engine_derivatives d
    WHERE NOT EXISTS (SELECT 1 FROM derivative_buffer.snapshots s WHERE s.exchange=d.exchange AND s.symbol=d.symbol)
    UNION ALL SELECT * FROM derivative_buffer.snapshots WHERE at IS NOT NULL;`)
  const stored = writer.prepare('SELECT * FROM engine_derivatives WHERE exchange=? AND symbol=?')
  const get = reader.prepare('SELECT * FROM derivative_buffer.snapshots WHERE exchange=? AND symbol=?')
  const put = reader.prepare('INSERT OR REPLACE INTO derivative_buffer.snapshots VALUES (?,?,?,?,?)')
  const hide = reader.prepare('DELETE FROM derivative_buffer.snapshots WHERE exchange=? AND symbol=?')
  const clear = reader.prepare('DELETE FROM derivative_buffer.snapshots')
  const append = writer.prepare('INSERT INTO engine_derivative_batches(data) VALUES (?)')
  const clearBatches = writer.prepare('DELETE FROM engine_derivative_batches')
  const remove = writer.prepare('DELETE FROM engine_derivatives WHERE exchange=? AND symbol=?')
  const all = reader.prepare('SELECT * FROM derivative_buffer.snapshots ORDER BY exchange,symbol')
  const oldRows = reader.prepare('SELECT * FROM derivative_buffer.snapshots WHERE at<?')
  const dirty = new Map()
  let size = 0, batches = 0, compaction = false, started = performance.now()
  const values = ({ exchange, symbol, funding, openInterest, at }) => [exchange, symbol, funding, openInterest, at]
  const loadBatches = writer.prepare('SELECT data FROM engine_derivative_batches ORDER BY id');
  for (const { data } of loadBatches.iterate()) {
    for (const row of JSON.parse(gunzipSync(data, { maxOutputLength: 8 * 1024 ** 2 }))) {
      if (!get.get(row[0], row[1])) size++
      put.run(...row)
    }
    batches++
  }

  const queue = deferred.group('derivative snapshots', () => {
    if (!dirty.size) return
    compaction = batches >= 35 || performance.now() - started >= COMPACT_MS || size >= MAX_ROWS * 0.75
    if (compaction) {
      for (const row of all.iterate()) {
        if (row.at === null) remove.run(row.exchange, row.symbol)
        else save.run(...values(row))
      }
      clearBatches.run()
    } else append.run(gzipSync(JSON.stringify([...dirty.values()]), { level: 1 }))
    onRollback(() => { compaction = false })
  }, () => {
    if (compaction) {
      clear.run()
      size = batches = 0
      compaction = false
      started = performance.now()
    } else if (dirty.size) batches++
    dirty.clear()
  })

  function stage(row, pending, persistLater = true) {
    const [exchange, symbol] = row, key = JSON.stringify([exchange, symbol])
    const previous = dirty.get(key)
    put.run(...row)
    if (!pending) size++
    if (persistLater) dirty.set(key, row)
    onRollback(() => {
      if (pending) put.run(...values(pending))
      else { hide.run(exchange, symbol); size-- }
      if (previous) dirty.set(key, previous)
      else dirty.delete(key)
    })
    if (persistLater && !queue.get(1)) queue.set(1, true)
  }
  const projection = {
    save(exchange, symbol, funding, openInterest, at) {
      if (at == null) return save.run(exchange, symbol, funding, openInterest, at)
      const pending = get.get(exchange, symbol), old = pending ?? stored.get(exchange, symbol)
      const rate = funding ?? old?.funding ?? null, interest = openInterest ?? old?.openInterest ?? null
      if (old && old.at === at && rate === old.funding && interest === old.openInterest) return
      if (!pending && size >= MAX_ROWS) return save.run(exchange, symbol, funding, openInterest, at)
      stage([exchange, symbol, rate, interest, at], pending)
    },
    expire(before) {
      expire.run(before)
      const tombstones = []
      for (const row of oldRows.iterate(before)) {
        tombstones.push([row.exchange, row.symbol, null, null, null])
      }
      for (const row of tombstones) stage(row, get.get(row[0], row[1]), false)
      if (tombstones.length) append.run(gzipSync(JSON.stringify(tombstones), { level: 1 }))
    },
  }
  projections.set(writer, projection)
  return projection
}
