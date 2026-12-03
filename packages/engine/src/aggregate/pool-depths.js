import { MARKET_POLICY } from '../../../store/src/markets.js'

const threshold = MARKET_POLICY.minPoolLiquidityUsd
const caches = new WeakMap()
// Every rebuild asks for every priced DEX asset in the same order, so a cache smaller than that set evicts each entry
// just before it is needed again and nearly every lookup reads SQLite (owner node 12-03: 273,468 priced DEX assets
// against 65,536 entries; these reads were ~21% of each 15 s rebuild). About 50 bytes per entry.
export const POOL_ADMISSION_MAX_ASSETS = 1_048_576
const MAX_ASSETS = POOL_ADMISSION_MAX_ASSETS

// Only classification uses this cache. It distinguishes missing depth, depth
// below the admission threshold, and depth at or above it.
export function poolAdmissionCache(writer) {
  const previous = caches.get(writer)
  if (previous) return previous

  const version = writer.prepare('PRAGMA main.data_version')
  const depths = new Map()
  // Assets whose depth is being read right now. A pool or market write for one of them during the read marks it,
  // and the read result is then not cached. Writes for other assets keep the read: the live node writes pools and
  // markets continuously, and a global revision discarded nearly every read (12-01 profile on 0.1.41).
  const reading = new Map()
  let dataVersion
  writer.function('invalidate_pool_admission', (base, quote) => {
    depths.delete(base)
    depths.delete(quote)
    if (reading.has(base)) reading.set(base, true)
    if (reading.has(quote)) reading.set(quote, true)
    return null
  })
  const invalidateMarket = row => `SELECT invalidate_pool_admission(base,quote) FROM main.markets
    WHERE id='dex:'||${row}.chain||':'||${row}.pool;`
  writer.exec(`
    CREATE TEMP TRIGGER book_pool_insert AFTER INSERT ON main.pools
      BEGIN ${invalidateMarket('new')} END;
    CREATE TEMP TRIGGER book_pool_delete AFTER DELETE ON main.pools WHEN old.liquidity IS NOT NULL
      BEGIN ${invalidateMarket('old')} END;
    CREATE TEMP TRIGGER book_pool_update AFTER UPDATE OF chain,pool,liquidity ON main.pools
      WHEN (old.chain,old.pool,old.liquidity>=${threshold}) IS NOT (new.chain,new.pool,new.liquidity>=${threshold})
      BEGIN ${invalidateMarket('old')} ${invalidateMarket('new')} END;
    CREATE TEMP TRIGGER book_dex_market_insert BEFORE INSERT ON main.markets WHEN new.id GLOB 'dex:*:*'
      BEGIN
        SELECT invalidate_pool_admission(base,quote) FROM main.markets WHERE id=new.id;
        SELECT invalidate_pool_admission(new.base,new.quote);
      END;
    CREATE TEMP TRIGGER book_dex_market_update AFTER UPDATE OF id,base,quote ON main.markets
      WHEN (new.id,new.base,new.quote) IS NOT (old.id,old.base,old.quote)
      BEGIN
        SELECT invalidate_pool_admission(old.base,old.quote) WHERE old.id GLOB 'dex:*:*';
        SELECT invalidate_pool_admission(new.base,new.quote) WHERE new.id GLOB 'dex:*:*';
      END;
    CREATE TEMP TRIGGER book_dex_market_delete AFTER DELETE ON main.markets WHEN old.id GLOB 'dex:*:*'
      BEGIN SELECT invalidate_pool_admission(old.base,old.quote); END;
  `)
  const cache = {
    *read(assets, readDepth) {
      const currentVersion = version.get().data_version
      if (dataVersion !== currentVersion) {
        depths.clear()
        for (const asset of reading.keys()) reading.set(asset, true)
        dataVersion = currentVersion
      }
      const result = new Map()
      let hits = 0
      for (const asset of assets) {
        let depth = depths.get(asset)
        if (depth === undefined) {
          reading.set(asset, false)
          try {
            depth = (yield* readDepth(asset, threshold)) ?? null
            if (!reading.get(asset)) {
              if (depths.size >= MAX_ASSETS) depths.delete(depths.keys().next().value)
              depths.set(asset, depth)
            }
          } finally {
            reading.delete(asset)
          }
        } else if (++hits % 256) {
          if (depth !== null) result.set(asset, depth)
          continue
        }
        if (depth !== null) result.set(asset, depth)
        yield
      }
      return result
    },
  }
  caches.set(writer, cache)
  return cache
}
