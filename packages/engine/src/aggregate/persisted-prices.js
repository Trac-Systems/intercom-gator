import { MARKET_POLICY } from '../../../store/src/markets.js'

const PAGE = 1024
const STALE_HISTORY_MS = 8 * 60_000
const HISTORY_SLOT_MS = 12_000
const HISTORY_SLOTS = STALE_HISTORY_MS / HISTORY_SLOT_MS

// Keep the fallback of an untouched asset without decoding its SQLite row on
// each rebuild. Price changes through the store writer and its projection are
// tracked by asset. SQLite's data_version also detects edits on other connections.
export class PersistedBookPrices {
  constructor(store) {
    const db = store.evidence ? store.reader : store.writer
    const visibility = store.evidence ? 'segment_visibility(p.asset,s.visibility)' : 's.visibility'
    const stale = store.evidence ? 'segment_stale_since(p.asset,s.staleSince)' : 's.staleSince'
    const select = source => `SELECT p.*, ${visibility} AS visibility, ${stale} AS staleSince
      FROM (${source}) p LEFT JOIN store_market_list s ON s.asset=p.asset`
    this.first = db.prepare(select(`SELECT * FROM prices ORDER BY asset LIMIT ${PAGE}`))
    this.page = db.prepare(select(`SELECT * FROM prices WHERE asset>? ORDER BY asset LIMIT ${PAGE}`))
    this.one = db.prepare(select('SELECT * FROM prices WHERE asset=?'))
    this.version = store.writer.prepare('PRAGMA main.data_version')
    this.rows = new Map()
    this.dirty = new Set()
    this.watch = () => store.watchPriceChanges(asset => this.dirty.add(asset))
    this.slot = 0
    this.scan = 0
    this.publication = { at: 0 }
    const snapshot = row => row && { ...row, priceText: row.price, price: Number(row.price),
      why: { pools: 0, stale: row.visibility === 'stale' } }
    // A cold read can page the durable snapshot without building another full in-memory book.
    this.startup = {
      get: asset => snapshot(this.one.get(asset)),
      has: asset => this.one.get(asset) !== undefined,
      values: function* () {
        let rows = this.first.all()
        for (;;) {
          for (const row of rows) yield snapshot(row)
          if (rows.length < PAGE) return
          rows = this.page.all(rows.at(-1).asset)
        }
      }.bind(this),
      *keys() { for (const row of this.values()) yield row.asset },
    }
  }

  save(asset, row) {
    if (!row) {
      this.rows.delete(asset)
      return
    }
    const entry = this.rows.get(asset)
    if (entry) {
      let same = true
      for (const field in entry.source) {
        if (entry.source[field] !== row[field]) { same = false; break }
      }
      if (same) return entry
    }
    // Keep a compact JS object. Rows returned by SQLite use dictionary storage.
    const { price, at, volume24h, marketCap, fdv, change1h, change24h, change7d, trust, agents, exchanges,
      trending, floor, floorCurrency, visibility, staleSince } = row
    const source = { price, at, volume24h, marketCap, fdv, change1h, change24h, change7d, trust, agents, exchanges,
      trending, floor, floorCurrency, visibility, staleSince }
    if (entry) {
      entry.source = source
      return entry
    }
    const added = { source, snapshot: null, basedOn: null, refreshAt: null, needsWrite: false, scan: 0 }
    this.rows.set(asset, added)
    return added
  }

  reload(asset) {
    return this.save(asset, this.one.get(asset))
  }

  stop() {
    this.unwatch?.()
    this.unwatch = null
    this.loadedVersion = null
  }

  *load() {
    this.unwatch ??= this.watch()
    const version = this.version.get().data_version
    const changed = this.dirty
    this.dirty = new Set()
    try {
      if (this.loadedVersion !== version) {
        // An external writer can change data_version without touching any price.
        // Retain matching entries and their snapshots, then discard missing keys.
        const scan = ++this.scan
        let rows = this.first.all()
        for (;;) {
          for (const row of rows) this.save(row.asset, row).scan = scan
          if (rows.length < PAGE) break
          yield
          rows = this.page.all(rows.at(-1).asset)
        }
        let n = 0
        for (const [asset, entry] of this.rows) {
          if (entry.scan !== scan) this.rows.delete(asset)
          if (++n % PAGE === 0) yield
        }
        this.loadedVersion = version
      }
      let n = 0
      for (const asset of changed) {
        this.reload(asset)
        if (++n % 128 === 0) yield
      }
    } catch (error) {
      for (const id of changed) this.dirty.add(id)
      throw error
    }
  }

  fallback(asset, entry, now, expiry, history) {
    const { source, snapshot, refreshAt, basedOn } = entry
    const { at, price: priceText, volume24h, marketCap, fdv, floor, floorCurrency } = source
    const staleSince = Math.min(source.staleSince ?? now, at + MARKET_POLICY.maxPriceAge, expiry ?? now)
    if (snapshot && entry.basedOn === source && snapshot.staleSince === staleSince && now < refreshAt) return snapshot

    const price = +priceText
    let { change1h, change24h, change7d } = source
    if ((refreshAt == null && source.trust !== 'red') || now >= (refreshAt ?? Infinity) ||
        (snapshot && (snapshot.at !== at || snapshot.priceText !== priceText))) {
      const figures = history(asset).map(close => close > 0 ? (price / close - 1) * 100 : null)
      ;[change1h, change24h, change7d] = figures
      entry.refreshAt = now + STALE_HISTORY_MS
    } else if (refreshAt == null) {
      // Spread the first refresh of restored red rows across the interval.
      entry.refreshAt = now + (++this.slot % HISTORY_SLOTS + 1) * HISTORY_SLOT_MS
    } else if (snapshot && basedOn?.change1h === change1h && basedOn?.change24h === change24h &&
        basedOn?.change7d === change7d) {
      // Another writer may have changed a cap while this rebuild calculated
      // new figures from the same price and candle history.
      ;({ change1h, change24h, change7d } = snapshot)
    }
    const trending = Math.log1p(volume24h) * (1 + Math.abs(change24h ?? 0) / 100)
    const publication = this.publication
    const why = snapshot?.at === at ? snapshot.why : {
      agents: 0, provenAgents: 0, provenSources: 0, provenVolume24h: 0, exchanges: 0,
      pools: 0, independentSources: 0, fresh: false, stale: true, spreadPct: null, depegs: [],
      // Advance the age only with the published generation.
      get ageMs() { return Math.max(0, publication.at - at) },
    }
    entry.basedOn = source
    entry.needsWrite = source.trust !== 'red' || source.agents !== 0 || source.exchanges !== 0 ||
      source.visibility !== 'stale' || source.staleSince !== staleSince ||
      source.trending !== (Number.isNaN(trending) ? null : trending) ||
      source.change1h !== change1h || source.change24h !== change24h || source.change7d !== change7d
    if (snapshot && snapshot.priceText === priceText && snapshot.at === at && snapshot.volume24h === volume24h &&
        snapshot.marketCap === marketCap && snapshot.fdv === fdv && snapshot.floor === floor &&
        snapshot.floorCurrency === floorCurrency && snapshot.staleSince === staleSince &&
        snapshot.change1h === change1h && snapshot.change24h === change24h && snapshot.change7d === change7d)
      return snapshot
    return entry.snapshot = {
      asset, price, priceText, priceReal: price, at, volume24h, marketCap, fdv, floor, floorCurrency,
      change1h, change24h, change7d, trending, trust: 'red', agents: 0, exchanges: 0, visibility: 'stale', staleSince, why,
    }
  }
}
