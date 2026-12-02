import { decimal } from '../obs/index.js'
import { formatUrl } from './http.js'
import { MARKET_POLICY } from '../../../store/src/markets.js'

/** Look up a specific Solana pool in the signed public directory, matching both mints. */
export async function solanaPair(api, http, { chain, pool, dex, token0, token1 }) {
  const pairs = await http.getPublic(formatUrl(api.url, { chain, address: token0 }), api.rpm)
  if (!Array.isArray(pairs)) throw new Error('Invalid pool reference response')
  return pairs.find(p => p?.chainId === chain && p.dexId === dex && p.pairAddress === pool &&
    ((p.baseToken?.address === token0 && p.quoteToken?.address === token1) ||
     (p.baseToken?.address === token1 && p.quoteToken?.address === token0)))
}

export async function checkSolanaPrice(api, http, registry, id, publish, clock) {
  const market = registry.markets.get(id)
  const token0 = registry.assets.get(market.base).address, token1 = registry.assets.get(market.quote).address
  const pair = await solanaPair(api, http, { chain: market.chain, pool: id.split(':')[2], dex: market.exchange, token0, token1 })
  if (!pair || !(Number(pair.priceNative) > 0)) return
  const price = decimal(pair.baseToken.address === token0 ? pair.priceNative : 1 / Number(pair.priceNative))
  if (price) publish([[id, price, '0', decimal(pair.volume?.h24), null, null, clock()]])
}

/** Normalize pool directory responses into ordered mint identities, quote price and USD turnover. */
export function solanaPools(source, json) {
  let rows = json?.data,
    unpack
  switch (source.id) {
    case 'raydium':
      rows = rows?.data
      unpack = (r) => ({
        address: r.id,
        a: r.mintA,
        b: r.mintB,
        price: r.price,
        volume: r.day?.volume,
        liquidity: r.tvl,
        kind: r.type,
        program: r.programId,
      })
      break
    case 'orca':
      unpack = (r) => ({
        address: r.address,
        a: r.tokenA,
        b: r.tokenB,
        price: r.price,
        volume: r.stats?.['24h']?.volume,
        liquidity: r.tvlUsdc,
        kind: 'whirlpool',
        at: Date.parse(r.updatedAt),
      })
      break
    case 'meteora':
      unpack = (r) => ({
        address: r.address,
        a: r.token_x,
        b: r.token_y,
        price: r.current_price,
        volume: r.volume?.['24h'],
        liquidity: r.tvl,
        kind: 'dlmm',
      })
      break
    default:
      return []
  }
  if (!Array.isArray(rows)) throw new Error('Invalid Solana pool directory')
  return rows
    .filter((r) => r && typeof r === 'object')
    .map(unpack)
    .filter(
      (r) =>
        r.a?.address &&
        r.b?.address &&
        (!r.program || !source.programs?.length || source.programs.includes(r.program)) &&
        decimal(r.price) &&
        +r.price > 0
    )
}

export async function fetchSolana(options, page = 1, after = null) {
  const { source, http } = options
  const url = new URL(formatUrl(source.url, { page, limit: 100 }))
  if (after) url.searchParams.set('next', after)
  const json = await http.get(url.href, source.rpm)
  recordSolanaPools(options, solanaPools(source, json))
  const cursor = json?.meta?.cursor?.next
  const listed = source.id === 'raydium' ? json?.data?.data : json?.data
  return { count: listed?.length ?? 0, cursor: typeof cursor === 'string' && cursor.length <= 512 ? cursor : null }
}

export function recordSolanaPools({ source, registry, publish, discover, clock, chain, fromHint = false }, pools) {
  const rows = [], discoveries = []
  registry.store.transaction(() => {
    for (const p of pools) {
      const now = clock()
      const discovery = {
        chain,
        dex: source.id,
        pool: p.address,
        kind: p.kind ?? 'pool',
        token0: p.a.address,
        token1: p.b.address,
        firstSeen: now,
        liquidity: Number(p.liquidity) || null,
      }
      const exists = registry.markets.has('dex:' + chain + ':' + p.address)
      // Passive directory walks list every pool down to dust (issue #2: ~120k pools, an ever-growing registry). A new
      // pool whose directory depth is below the market floor is not registered; known pools, pools without a reported
      // depth and pools looked up for a specific token (fromHint) are unaffected.
      const depth = p.liquidity === null || p.liquidity === undefined || p.liquidity === '' ? NaN : Number(p.liquidity)
      if (!exists && !fromHint && Number.isFinite(depth) && depth < MARKET_POLICY.minPoolLiquidityUsd) continue
      const market = registry.pool(discovery, { token0: p.a, token1: p.b }, fromHint)
      if (!market) continue
      if (!exists) discoveries.push(discovery)
      // Wrapped SOL resolves to solana:native, so a raw mint comparison can invert a SOL price.
      const price = market.base === registry.token(chain, p.a.address).id ? p.price : 1 / Number(p.price)
      // Directories publish USD turnover. Base turnover is unknown.
      rows.push([market.id, decimal(price), '0', decimal(p.volume), null, null, Number.isFinite(p.at) ? p.at : now])
    }
  })
  for (const discovery of discoveries) discover(discovery)
  publish(rows)
}
