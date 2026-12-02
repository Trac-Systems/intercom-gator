import { loadBundle } from '@gator/bundle'
import { openStore } from '@gator/store'
import { Engine, migrations } from '../../src/index.js'

export const BOOK_TIME = Date.UTC(2026, 11, 2, 18)

export function wideBook(count, { dex = false, extraMigrations = [] } = {}) {
  const bundle = structuredClone(loadBundle())
  bundle.exchanges = bundle.exchanges.filter(exchange => exchange.id === 'bitstamp')
  bundle.tokens.tokens = []
  let now = BOOK_TIME
  const store = openStore({ file: ':memory:', profile: 'large', segmented: true, clock: () => now, migrations: [...migrations, ...extraMigrations] })
  const ownKey = 'a'.repeat(64)
  const engine = new Engine({ bundle, store, transport: { publicKey: ownKey }, clock: () => now, profile: 'large' })
  const { book, registry } = engine
  const ids = [], observations = []
  store.transaction(() => {
    for (let i = 0; i < count; i++) {
      const address = '0x' + i.toString(16).padStart(40, '0')
      const id = 'ethereum:' + address
      const asset = { id, address, chain: 'ethereum', name: 'Test ' + i, symbol: 'T' + i, supply: i + 1 }
      registry.assets.set(id, asset)
      registry.saveAsset(asset)
      const pool = '0x' + (i + count).toString(16).padStart(40, '0')
      const market = dex && i % 4 === 0
        ? { id: 'dex:ethereum:' + pool, base: id, quote: 'fiat:USD', kind: 'dex', chain: 'ethereum', exchange: 'fixture' }
        : { id: 'cex:bitstamp:T' + i + '-USD', base: id, quote: 'fiat:USD', kind: 'cex', exchange: 'bitstamp' }
      registry.register(market)
      if (market.kind === 'dex') store.upsertPool({ chain: 'ethereum', pool, dex: 'fixture', kind: 'v2',
        token0: address, token1: 'native', firstSeen: now, liquidity: i % 8 ? 50_000 : 100 })
      ids.push(id)
      observations.push(market.id)
    }
  })
  function update(offset = 0, at = now, omit = 0) {
    now = at
    book.latest = new Map()
    book.latestChecked = now
    for (let i = 0; i < observations.length - omit; i++) {
      const market = observations[i]
      book.latest.set(market, new Map([[ownKey, {
        price: String((i % 40) + offset + 1), srcTs: now, baseVol24h: '50000',
      }]]))
    }
    book.dirty = true
  }
  return { engine, store, book, ids, update, close() { book.stop(); store.close() } }
}
