import { assetAddress, moveChain } from '../sources/move/identity.js';
import { setTimeout as delay } from 'node:timers/promises';
import { routerFor } from './routes.js';
import { deploymentId } from '../sources/bundle-adapter.js';
import { DAY, isAddress } from './values.js';

// Volume can be observed before supply is available for BTC dominance (and vice versa).
export const independentMarketDays = {
  id: 'engine:intel-002-market-days',
  up(db) {
    db.exec(`CREATE TABLE intel_market_days_new (
      at INTEGER PRIMARY KEY, observedAt INTEGER NOT NULL, volumeUsd REAL, btcDominance REAL
    ) STRICT;
    INSERT INTO intel_market_days_new SELECT at,observedAt,volumeUsd,btcDominance FROM intel_market_days;
    DROP TABLE intel_market_days;
    ALTER TABLE intel_market_days_new RENAME TO intel_market_days;`);
  },
};

const priceAssets = [['bitcoin:native', 'btcClose'], ['ethereum:native', 'ethClose']];
const lookback = 121; // 91 completed days for the score 30 days ago.

/** Keep one bounded cache entry per asset. Requests (including failures) share the
 * UTC day's allowance. A fresh local candle always takes priority over cached closes. */
function dailyPrices(engine) {
  const { store, registry } = engine, requests = new Map();

  function readyAt(asset, range) {
    // The first intel refresh can precede market discovery. Wait for a convertible
    // daily route before spending the day's only attempt on an empty registry.
    const convertible = new Map([['fiat:USD', true]]);
    let ready = null;
    for (const m of registry.markets.values()) {
      if (m.base !== asset || m.kind !== 'cex' || !m.symbol) continue;
      const spec = registry.venues.get(m.exchange)?.candles;
      if (!spec?.intervals?.['1d']) continue;
      if (!convertible.has(m.quote)) convertible.set(m.quote, store.candles({ ...range, asset: m.quote, limit: 1 }).length > 0);
      if (!convertible.get(m.quote)) continue;
      // BTC and ETH often share their only host. Respect its existing cooldown
      // before dispatching the next asset through CandleHistory's scheduler.
      const bucket = engine.http?.hosts?.get(new URL(spec.url).origin);
      ready = Math.max(ready ?? 0, bucket?.next ?? 0);
    }
    return ready;
  }

  async function venueCloses(asset, day, fetchMissing) {
    const current = requests.get(asset);
    if (current?.day === day) return current.result;
    const key = 'intel:fear-greed:closes/' + asset, saved = store.getSetting?.(key);
    if (saved?.day === day) return saved.closes;
    const from = Math.max(0, day - lookback * DAY);
    const range = { tf: '1d', from, to: day, limit: lookback + 1 };
    const closes = new Map(saved?.closes?.filter(([ts]) => ts >= from && ts < day));
    if (!fetchMissing) return [...closes];
    const ready = readyAt(asset, range);
    if (ready === null || (engine.budget && engine.budget.used >= engine.budget.limit)) return [...closes];
    const entry = { day };
    async function fetchCloses() {
      let bars;
      const wait = ready - engine.clock();
      if (wait > 0) {
        await delay(wait, undefined, { signal: engine.http?.signal });
        const latest = store.getSetting?.(key);
        if (latest?.day === day) return latest.closes;
      }
      if (Math.floor(engine.clock() / DAY) * DAY !== day) return [...closes];
      // Record the attempt before dispatch so a same-day restart also respects the cap.
      store.setSetting?.(key, { day, closes: [...closes] });
      try { bars = await engine.candles(asset, range); }
      catch { return [...closes]; } // A venue or its budget can be unavailable.
      for (const { ts, close } of bars) {
        if (Number.isSafeInteger(ts) && ts % DAY === 0 && ts >= from && ts < day && Number.isFinite(+close) && +close > 0) {
          closes.set(ts, close);
        }
      }
      const result = [...closes];
      if (requests.get(asset) === entry) store.setSetting?.(key, { day, closes: result });
      return result;
    }
    requests.set(asset, entry);
    entry.result = fetchCloses().catch(error => {
      if (requests.get(asset) === entry) requests.delete(asset);
      throw error;
    });
    return entry.result;
  }

  return async function fill(days, from, to, backfillFrom) {
    const day = Math.floor(engine.clock() / DAY) * DAY;
    const start = Math.max(0, from), limit = Math.ceil((to - start) / DAY);
    if (limit <= 0) return;
    const readLocal = asset => store.candles({ asset, tf: '1d', from: start, to, limit })
      .filter(c => Number.isFinite(+c.close) && +c.close > 0);
    function setClose(ts, field, close) {
      if (!days.has(ts)) days.set(ts, { at: ts });
      days.get(ts)[field] = close;
    }
    if (start < day && to > day - lookback * DAY) {
      const first = Math.max(start, backfillFrom, day - lookback * DAY), end = Math.min(day, to);
      const need = Math.ceil((end - first) / DAY);
      for (const [asset, field] of priceAssets) {
        const local = readLocal(asset);
        if (local.length === limit) continue;
        const have = local.filter(c => c.ts >= first && c.ts < end).length;
        for (const [ts, close] of await venueCloses(asset, day, have < need)) {
          if (ts >= start && ts < to) setClose(ts, field, close);
        }
      }
    }
    // Overlay both assets after all venue reads, including local observations received in flight.
    for (const [asset, field] of priceAssets) {
      for (const { ts, close } of readLocal(asset)) setClose(ts, field, close);
    }
  };
}

/** Read market data through the shared store and the engine's budgeted candle history. */
export function engineData(engine) {
  const { store, bundle, registry } = engine;
  // The asset's markets through indexes only (asset_markets for the base side, markets(quote) for the quote side);
  // `base=? OR quote=?` on markets scanned the whole table for every listed discovery (/new took 10-25 s).
  const assetMarkets = 'SELECT market FROM asset_markets WHERE asset=:asset UNION SELECT id FROM markets WHERE quote=:asset';
  const pools = store.reader.prepare(`SELECT p.*, min(p.firstSeen) OVER () AS poolSeen FROM (${assetMarkets}) x
    JOIN markets m ON m.id=x.market AND m.kind='dex' JOIN pools p ON p.chain=m.chain AND p.pool=substr(m.id, length(m.chain)+6)
    ORDER BY p.liquidity DESC NULLS LAST, p.firstSeen DESC LIMIT 1`);
  const poolSeenAt = store.reader.prepare('SELECT firstSeen FROM pools WHERE chain=? AND pool=?');
  const trades = store.reader.prepare(`SELECT count(*) AS n FROM engine_trades
    WHERE market IN (${assetMarkets}) AND at>=:from AND at<:to`);
  const moveTrades = engine.move?.size && store.reader.prepare(`SELECT count(*) AS n FROM (${assetMarkets}) x
    JOIN markets m ON m.id=x.market AND m.chain=:chain
    JOIN engine_move_swaps s ON s.chain=m.chain AND s.pool=substr(m.id,length(m.chain)+6)
    WHERE s.at>=:from AND s.at<:to`);
  const dailyGlobals = store.reader.prepare('SELECT * FROM intel_market_days WHERE at>=? AND at<?');
  const globalWrite = store.writer.prepare(`INSERT INTO intel_market_days(at,observedAt,volumeUsd,btcDominance) VALUES (?,?,?,?)
    ON CONFLICT(at) DO UPDATE SET observedAt=excluded.observedAt,
    volumeUsd=coalesce(excluded.volumeUsd,volumeUsd), btcDominance=coalesce(excluded.btcDominance,btcDominance)
    WHERE excluded.observedAt >= intel_market_days.observedAt`);
  const quoted = new Set((bundle.dex?.evm ?? []).flatMap(d => (d.quoteTokens ?? []).map(q => d.chain + ':' + q.address.toLowerCase())));
  const fillPrices = dailyPrices(engine);
  function poolFor(asset) {
    return pools.get({ asset });
  }
  const blockSeconds = new Map((bundle.chains ?? []).map(c => [c.id, c.blockTimeSeconds]));
  /** When an EVM pool's creation block was mined: the chain head's own timestamp minus the blocks since, at the pace
   * this node measured (or the signed block time). Undefined without a head read or a block. */
  function blockTime(row) {
    const source = engine.evm?.get(row?.chain), head = source?.latest, measured = source?.blockSeconds;
    const seconds = measured ?? blockSeconds.get(row?.chain);
    if (!head || !(seconds > 0) || !Number.isSafeInteger(row.block) || !Number.isSafeInteger(head.tip) ||
        !Number.isSafeInteger(head.ts) || row.block > head.tip) return undefined;
    const at = Math.round(head.ts * 1000 - (head.tip - row.block) * seconds * 1000);
    // Before the node has measured the pace, the signed block time may be stale (BSC 0.75 s signed, 0.45 s real):
    // then it only dates a clearly old pool (two days and more stays more than a day even at half the pace).
    return measured == null && head.ts * 1000 - at < 2 * DAY ? undefined : at;
  }
  function metricsFor(asset, time = engine.clock()) {
    const row = poolFor(asset), window = { asset, from: time - DAY, to: time + 1 };
    const n = moveTrades && moveChain(row?.chain) ? moveTrades.get({ ...window, chain: row.chain }).n : trades.get(window).n;
    return { liquidityUsd: row?.liquidity, trades: n, createdEstimate: blockTime(row), poolSeen: row?.poolSeen };
  }
  let metricsPages;
  function prepareMetricsPages() {
    const pageSize = 128, tradeSize = 512;
    const marketPage = page => store.reader.prepare(`WITH page AS MATERIALIZED (${page})
      SELECT x.id,x.cursor,m.chain AS marketChain,p.* FROM page x LEFT JOIN markets m ON m.id=x.id
      LEFT JOIN pools p ON m.kind='dex' AND p.chain=m.chain AND p.pool=substr(m.id,length(m.chain)+6)
      ORDER BY x.cursor`);
    const byBase = marketPage(`SELECT market AS id,market AS cursor FROM asset_markets WHERE asset=? AND market>?
      ORDER BY market LIMIT ${pageSize}`);
    const byQuote = marketPage(`SELECT id,rowid AS cursor FROM markets WHERE quote=? AND rowid>?
      ORDER BY rowid LIMIT ${pageSize}`);
    const tradesPage = table => `SELECT at,block,idx FROM ${table} WHERE market=:market AND
      (at,block,idx)>(:at,:block,:idx) AND at<:to`;
    const pendingTrades = store.reader.prepare("SELECT 1 FROM pragma_database_list WHERE name='trade_buffer'").get();
    const tradeRows = store.reader.prepare(tradesPage('main.engine_trades') + (pendingTrades
      ? ' UNION ALL ' + tradesPage('trade_buffer.pending_trades') : '') + ` ORDER BY at,block,idx LIMIT ${tradeSize}`);
    const swapRows = moveTrades && store.reader.prepare(`SELECT event,at FROM engine_move_swaps
      WHERE chain=? AND pool=? AND event>? ORDER BY event LIMIT ${tradeSize}`);
    return { byBase, byQuote, tradeRows, swapRows, pageSize, tradeSize };
  }
  const hasTradeCursor = store.reader.prepare("SELECT 1 FROM pragma_table_info('engine_trades') WHERE name='idx'").get();
  function* metricsSteps(asset, time) {
    if (!hasTradeCursor) return metricsFor(asset, time);
    const { byBase, byQuote, tradeRows, swapRows, pageSize, tradeSize } = metricsPages ??= prepareMetricsPages();
    const markets = new Map();
    let best, firstSeen = Infinity;
    for (const [page, start] of [[byBase, ''], [byQuote, -Infinity]]) {
      let after = start;
      for (;;) {
        const rows = page.all(asset, after);
        for (const row of rows) {
          if (markets.has(row.id)) continue;
          markets.set(row.id, row.marketChain);
          if (!row.pool) continue;
          firstSeen = Math.min(firstSeen, row.firstSeen);
          const depth = row.liquidity ?? -Infinity, bestDepth = best?.liquidity ?? -Infinity;
          if (!best || depth > bestDepth || (depth === bestDepth && (row.firstSeen > best.firstSeen ||
            (row.firstSeen === best.firstSeen && row.id < best.id)))) best = row;
        }
        if (rows.length < pageSize) break;
        after = rows.at(-1).cursor;
        yield;
      }
    }
    const from = time - DAY, to = time + 1;
    let count = 0;
    for (const [market, chain] of markets) {
      if (swapRows && moveChain(best?.chain)) {
        if (chain !== best.chain) continue;
        let event = '';
        for (;;) {
          const rows = swapRows.all(chain, market.slice(chain.length + 5), event);
          for (const row of rows) if (row.at >= from && row.at < to) count++;
          if (rows.length < tradeSize) break;
          event = rows.at(-1).event;
          yield;
        }
      } else {
        let after = { at: from, block: -Infinity, idx: -Infinity };
        for (;;) {
          const rows = tradeRows.all({ market, ...after, to });
          count += rows.length;
          if (rows.length < tradeSize) break;
          after = rows.at(-1);
          yield;
        }
      }
      yield;
    }
    return { liquidityUsd: best?.liquidity, trades: count, createdEstimate: blockTime(best),
      poolSeen: firstSeen === Infinity ? undefined : firstSeen };
  }
  function sampleGlobal(at) {
    const { volume24h, btcDominance } = engine.global();
    const volume = Number.isFinite(volume24h) && volume24h >= 0 ? volume24h : null;
    const dominance = Number.isFinite(btcDominance) && btcDominance > 0 && btcDominance <= 100 ? btcDominance : null;
    if (volume !== null || dominance !== null) globalWrite.run(Math.floor(at / DAY) * DAY, at, volume, dominance);
  }
  return {
    rpc: engine.rpc, bundle, store, transport: engine.transport, now: engine.clock,
    isMuted: key => engine.book.muted(key),
    isProven: key => engine.book.isProven(key),
    isFollowed: key => engine.book.followed(key),
    // A signed token is established on every chain: a new pool of it (a fresh UNI/WETH pair) is no new token.
    isKnownAsset: id => quoted.has(id) || id.endsWith(':native') || !!registry.seedIds?.has(id),
    resolveAssets(m) {
      const market = m.t === 'pool' ? 'dex:' + m.chain + ':' + (isAddress(m.pool) ? m.pool.toLowerCase() : m.pool)
        : 'cex:' + m.exchange + ':' + m.symbol;
      const known = registry.markets.get(market);
      return known ? [known.base] : (m.chain === 'tron' || moveChain(m.chain)) ? [] : undefined;
    },
    resolveSymbol(sym) {
      const ids = registry.symbols.get(sym);
      return ids?.size === 1 ? [...ids][0] : null;
    },
    resolveContext(asset) {
      const p = poolFor(asset);
      if (!p) return {};
      const dex = bundle.dex?.evm?.find(d => d.chain === p.chain);
      const matches = dex?.deployments?.filter(d => d.kind === p.kind &&
        (d.name === p.dex || deploymentId(d.name) === p.dex));
      const deployment = matches?.length === 1 ? matches[0] : undefined;
      const pool = { address: p.pool, kind: p.kind, router: routerFor(p.chain, deployment), routerKind: deployment?.routerKind,
        factory: deployment?.address, discoveryTx: p.tx };
      // Quote tokens rarely carry their own price row: a wrapped native quote takes the chain's native price
      // (stablecoin quotes are valued at $1 inside the risk check).
      const native = bundle.chains?.find(c => c.id === p.chain)?.native?.symbol;
      const price = t => store.getPrice(p.chain + ':' + (moveChain(p.chain) ? assetAddress(p.chain,t) : t))?.price ?? (dex?.quoteTokens?.some(q =>
        q.address?.toLowerCase() === t && q.symbol === 'W' + native) ? store.getPrice(p.chain + ':native')?.price : undefined);
      const prices = Object.fromEntries([p.token0, p.token1].map(t => [t, price(t)]));
      return { pool, prices, lockers: dex?.lockers, liquidityUsd: Number.isFinite(p.liquidity) ? p.liquidity : undefined };
    },
    metricsSteps,
    metricsFor,
    /** When this node first saw a DEX market's pool (`dex:<chain>:<pool>`), if it knows the pool. */
    poolSeen(market) {
      const chain = market.split(':', 2)[1];
      return poolSeenAt.get(chain, market.slice(5 + chain.length))?.firstSeen;
    },
    sampleGlobal(at) {
      const book = engine.book;
      if (book?.coldRead) {
        return book.firstPublication.promise.then(ready => { if (ready) sampleGlobal(at); });
      }
      sampleGlobal(at);
    },
    async dailyMarket({ from, to }, { backfillFrom = from } = {}) {
      const days = new Map(dailyGlobals.all(from, to).map(r => [r.at, r]));
      await fillPrices(days, from, to, backfillFrom);
      return [...days.values()];
    },
  };
}
