import { gzipSync, gunzipSync } from 'node:zlib'

const MAX_SYMBOLS_PER_VENUE = 32_768
const SYMBOLS_PER_FRAME = 1024
const projections = new WeakMap()
const decode = data => JSON.parse(gunzipSync(data, { maxOutputLength: 2 * 1024 ** 2 }))

function symbolsForStore(writer) {
  writer.exec(`CREATE TABLE IF NOT EXISTS engine_cex_symbol_batches (
    exchange TEXT NOT NULL, id INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(exchange, id)
  ) STRICT, WITHOUT ROWID`)
  const read = writer.prepare('SELECT data FROM engine_cex_symbol_batches WHERE exchange=? ORDER BY id')
  const legacy = writer.prepare('SELECT 1 FROM engine_cex_symbols WHERE exchange=? AND symbol=?')
  const append = writer.prepare(`INSERT INTO engine_cex_symbol_batches
    SELECT :exchange,coalesce(max(id),0)+1,:data FROM engine_cex_symbol_batches WHERE exchange=:exchange`)
  return { read, legacy, append, known: new Map() }
}

export function readCatalogAliases(writer) {
  const aliases = new Map()
  if (!writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='engine_cex_symbol_batches'").get()) return aliases
  const batches = writer.prepare('SELECT data FROM engine_cex_symbol_batches ORDER BY exchange,id')
  for (const { data } of batches.iterate()) {
    const [kind, rows] = decode(data)
    if (kind === 'aliases') for (const [market, symbol] of rows) aliases.set(market, symbol)
  }
  return aliases
}

/** An exchange catalogue's first sightings are immutable. Persist a response
 * together with its market identities and the initial-catalogue marker. */
export function cexSymbolBatch(store, exchange) {
  const { writer, deferred, onRollback } = store
  const legacyInsert = writer.prepare('INSERT OR IGNORE INTO engine_cex_symbols VALUES (?,?,?)')
  const insert = (symbol, at) => legacyInsert.run(exchange, symbol, at).changes !== 0
  if (!deferred) return { add: insert, save() {} }

  let projection = projections.get(writer)
  if (!projection) {
    projection = symbolsForStore(writer)
    projections.set(writer, projection)
  }
  let roster = projection.known.get(exchange)
  if (!roster) {
    roster = { symbols: new Set(), aliases: 0 }
    for (const { data } of projection.read.iterate(exchange)) {
      const [kind, rows] = decode(data)
      if (kind === 'aliases') roster.aliases += rows.length
      else for (const [symbol] of rows) roster.symbols.add(symbol)
    }
    projection.known.set(exchange, roster)
  }
  const added = [], aliases = [], known = roster.symbols
  function save(kind, rows) {
    for (let i = 0; i < rows.length; i += SYMBOLS_PER_FRAME) {
      const data = gzipSync(JSON.stringify([kind, rows.slice(i, i + SYMBOLS_PER_FRAME)]), { level: 1 })
      projection.append.run({ exchange, data })
    }
    rows.length = 0
  }
  return {
    add(symbol, at) {
      if (known.has(symbol)) return false
      if (known.size >= MAX_SYMBOLS_PER_VENUE) return insert(symbol, at)
      if (projection.legacy.get(exchange, symbol)) return false
      known.add(symbol)
      added.push([symbol, at])
      onRollback(() => known.delete(symbol))
      return true
    },
    alias(market, symbol) {
      if (roster.aliases >= MAX_SYMBOLS_PER_VENUE || typeof symbol !== 'string' || symbol.length > 256) return false
      roster.aliases++
      aliases.push([market, symbol])
      onRollback(() => { roster.aliases-- })
      return true
    },
    save() {
      save('symbols', added)
      save('aliases', aliases)
    },
  }
}
