import { MARKET_POLICY } from '../../../store/src/markets.js'

const threshold = MARKET_POLICY.minPoolLiquidityUsd
const caches = new WeakMap()
const MAX_ASSETS = 65_536

// Only classification uses this cache. It distinguishes missing depth, depth
// below the admission threshold, and depth at or above it.
export function poolAdmissionCache(writer) {
  const previous = caches.get(writer)
  if (previous) return previous

  const version = writer.prepare('PRAGMA main.data_version')
  const depths = new Map()
  let dataVersion, revision = 0
  writer.function('invalidate_pool_admission', (base, quote) => {
    depths.delete(base)
    depths.delete(quote)
    revision++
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
        revision++
        dataVersion = currentVersion
      }
      const result = new Map()
      for (const asset of assets) {
        let depth = depths.get(asset)
        if (depth === undefined) {
          const before = revision
          depth = (yield* readDepth(asset, threshold)) ?? null
          if (revision === before) {
            if (depths.size >= MAX_ASSETS) depths.delete(depths.keys().next().value)
            depths.set(asset, depth)
          }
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
