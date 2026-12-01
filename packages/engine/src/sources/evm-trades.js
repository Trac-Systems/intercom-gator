const MAX_PENDING = 8192
const projections = new WeakMap()

export function evmTrades(store) {
  const { writer, reader, deferred, onRollback } = store
  const existing = projections.get(writer)
  if (existing) return existing
  const save = writer.prepare('INSERT OR IGNORE INTO main.engine_trades VALUES (?,?,?,?,?)')
  const purge = writer.prepare('DELETE FROM main.engine_trades WHERE at<?')
  if (!deferred) return { save, purge }

  for (const db of [writer, reader]) db.exec(`ATTACH DATABASE ':memory:' AS trade_buffer;
    CREATE TABLE trade_buffer.pending_trades (
      market TEXT NOT NULL, block INTEGER NOT NULL, idx INTEGER NOT NULL,
      at INTEGER NOT NULL, baseVolume REAL NOT NULL, PRIMARY KEY(market,block,idx)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX trade_buffer.pending_trades_time ON pending_trades(market,at);
    CREATE TEMP VIEW engine_trades AS SELECT * FROM main.engine_trades
      UNION ALL SELECT * FROM trade_buffer.pending_trades;`)
  const add = writer.prepare('INSERT OR IGNORE INTO trade_buffer.pending_trades VALUES (?,?,?,?,?)')
  const show = reader.prepare('INSERT INTO trade_buffer.pending_trades VALUES (?,?,?,?,?)')
  const hide = reader.prepare('DELETE FROM trade_buffer.pending_trades WHERE market=? AND block=? AND idx=?')
  const known = writer.prepare('SELECT 1 FROM main.engine_trades WHERE market=? AND block=? AND idx=?')
  const validMarket = writer.prepare('SELECT 1 FROM markets WHERE id=?')
  const expireWriter = writer.prepare('DELETE FROM trade_buffer.pending_trades WHERE at<?')
  const expireReader = reader.prepare('DELETE FROM trade_buffer.pending_trades WHERE at<?')
  const expired = writer.prepare('SELECT * FROM trade_buffer.pending_trades WHERE at<?')
  const purgeBatch = writer.prepare(`DELETE FROM main.engine_trades WHERE (market,block,idx) IN
    (SELECT market,block,idx FROM main.engine_trades WHERE at<? ORDER BY at LIMIT 512)`)
  const saveBatch = writer.prepare(`INSERT OR IGNORE INTO main.engine_trades
    SELECT * FROM trade_buffer.pending_trades ORDER BY market,block,idx`)
  const clearWriter = writer.prepare('DELETE FROM trade_buffer.pending_trades')
  let size = 0
  const batch = deferred.group('EVM trades', () => {
    saveBatch.run()
    clearWriter.run()
  }, () => {
    reader.exec('DELETE FROM trade_buffer.pending_trades')
    size = 0
  })

  function clearExpired(before) {
    const rows = expired.all(before)
    if (!rows.length) return
    expireWriter.run(before)
    expireReader.run(before)
    size -= rows.length
    onRollback(() => {
      for (const { market, block, idx, at, baseVolume } of rows) show.run(market, block, idx, at, baseVolume)
      size += rows.length
    })
  }
  const projection = {
    save: {
      run(market, block, idx, at, volume) {
        if (known.get(market, block, idx)) return
        if (size >= MAX_PENDING || !validMarket.get(market)) { save.run(market, block, idx, at, volume); return }
        if (!add.run(market, block, idx, at, volume).changes) return
        show.run(market, block, idx, at, volume)
        size++
        onRollback(() => { hide.run(market, block, idx); size-- })
        if (!batch.get(1)) batch.set(1, true)
      },
    },
    purge,
    expire(before) {
      purge.run(before)
      clearExpired(before)
    },
  }
  projections.set(writer, projection)
  store.onPrune(function* (_db, { now }) {
    const before = now - 86400_000
    while (purgeBatch.run(before).changes === 512) yield
    clearExpired(before)
  })
  return projection
}
