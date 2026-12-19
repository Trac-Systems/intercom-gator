import { OBS_SPAN_MS } from './observations.js';
import { isSummaryTab, summaryRows } from './market-tabs.js';
import { decimal, integer, page } from './values.js';
import { assetRanks } from './asset-ranks.js';
import { marketProjection } from './market-projection.js';
import { priceProjection } from './price-projection.js';
import { finishSteps, writeSlices } from './work-slices.js';

/** Shared limits for market lists, retention and book admission. All ages are milliseconds. */
export const MARKET_POLICY = Object.freeze({
  maxPriceAge: 3_600_000,
  maxNewAge: 86_400_000,
  forgetAfter: 7 * 86_400_000,
  minPoolLiquidityUsd: 10_000,
  // Gainers and losers: a red price or a thin market (INDEX +4,587% on $3.5k) is not a mover.
  moverMinVolumeUsd: 50_000,
  ingestWindow: 60_000,
  unprovenPerKey: 120,
  unprovenTotal: 2000,
});

// The staged book overrides the deferred projection only after its publication.
export const projectedPrice = (name, base = 'p', delta = 'd', book = 'b') =>
  `(CASE WHEN ${book}.asset IS NOT NULL THEN ${book}.${name}
    WHEN ${delta}.asset IS NOT NULL THEN ${delta}.${name} ELSE ${base}.${name} END)`;
export const joinBookPrices = (asset, alias = 'b') =>
  `LEFT JOIN price_buffer.book_prices ${alias} ON segment_book_prices() AND ${alias}.asset=${asset}`;

/** @param {import('./database.js').StoreDatabase} db */
export function* marketAccessors(db) {
  const { writer, reader, transaction, inTransaction, evidence, deferred } = db;
  const ranks = yield* assetRanks(db);
  // Join the indexed inputs directly. A LEFT JOIN on the union view would
  // materialize every price even for a single-asset lookup.
  const priceColumn = name => deferred ? projectedPrice(name) : 'p.' + name;
  const assetsAt = (time, candidates) => (candidates ? ` FROM (${candidates}) c CROSS JOIN main.assets a ON a.id=c.asset` :
    ' FROM main.assets a') + ` LEFT JOIN main.prices p ON p.asset=a.id
    ${deferred ? 'LEFT JOIN price_buffer.price_deltas d ON d.asset=a.id ' + joinBookPrices('a.id') : ''}
    LEFT JOIN store_market_list s ON s.asset=a.id CROSS JOIN (SELECT ${time} AS now) list_clock`;
  const joined = assetsAt('?');
  const sorts = {
    rank: 'a.rank', symbol: 'a.symbol COLLATE NOCASE', name: 'a.name COLLATE NOCASE', views: 'a.views',
    price: priceColumn('priceReal'), change1h: priceColumn('change1h'), change24h: priceColumn('change24h'),
    change7d: priceColumn('change7d'), volume24h: priceColumn('volume24h'), marketCap: priceColumn('marketCap'),
    fdv: priceColumn('fdv'), trending: priceColumn('trending'),
  };
  const mover = `coalesce(${priceColumn('trust')},'') <> 'red' AND ${sorts.volume24h} >= ${MARKET_POLICY.moverMinVolumeUsd}`;
  const tabs = {
    all: "a.kind='token'", nfts: "a.kind='nft'", watch: 'a.id IN (SELECT asset FROM watchlist)',
    trending: `a.kind='token' AND ${sorts.trending} IS NOT NULL`,
    gainers: `a.kind='token' AND ${sorts.change24h} > 0 AND ${mover}`,
    losers: `a.kind='token' AND ${sorts.change24h} < 0 AND ${mover}`,
  };
  // A derived list index. Existing stores start without standing evidence until the book refreshes them.
  writer.exec(`CREATE TABLE IF NOT EXISTS store_market_list (
    asset TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE, firstSeen INTEGER NOT NULL, lastObserved INTEGER,
    forgotten INTEGER NOT NULL DEFAULT 0, visibility TEXT NOT NULL DEFAULT 'unconfirmed'
      CHECK(visibility IN ('live','stale','unconfirmed','dust')), staleSince INTEGER
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS store_market_forgotten ON store_market_list(asset) WHERE forgotten<>0`);
  let clock = Date.now, tracking = false;
  const register = writer.prepare('INSERT OR IGNORE INTO store_market_list(asset,firstSeen) VALUES (?,?)');
  let snapshots;
  if (deferred) writer.function('segment_price_at', asset => snapshots.get(asset)?.at ?? null);
  const removePrice = writer.prepare('DELETE FROM prices WHERE asset=?');
  const removeNewerPrice = writer.prepare('DELETE FROM prices WHERE asset=? AND at>?');
  const clearMarketCap = writer.prepare('UPDATE prices SET marketCap=NULL WHERE asset=? AND marketCap IS NOT NULL');
  const savePrice = writer.prepare(`INSERT INTO prices(asset,price,at,change1h,change24h,change7d,
    volume24h,marketCap,fdv,trust,agents,exchanges,trending,floor,floorCurrency) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(asset) DO UPDATE SET price=excluded.price, at=excluded.at, change1h=excluded.change1h,
    change24h=excluded.change24h, change7d=excluded.change7d, volume24h=excluded.volume24h,
    marketCap=excluded.marketCap, fdv=excluded.fdv, trust=excluded.trust, agents=excluded.agents,
    exchanges=excluded.exchanges, trending=excluded.trending, floor=excluded.floor,
    floorCurrency=excluded.floorCurrency WHERE ${deferred ? '' : 'excluded.at >= prices.at AND'}
      (price,at,change1h,change24h,change7d,volume24h,marketCap,fdv,trust,agents,exchanges,trending,floor,floorCurrency)
      IS NOT (excluded.price,excluded.at,excluded.change1h,excluded.change24h,excluded.change7d,excluded.volume24h,
        excluded.marketCap,excluded.fdv,excluded.trust,excluded.agents,excluded.exchanges,excluded.trending,
        excluded.floor,excluded.floorCurrency)`);
  if (deferred) snapshots = yield* priceProjection(db, savePrice, removePrice);
  const activity = writer.prepare(`INSERT INTO store_market_list(asset,firstSeen,lastObserved) VALUES (:asset,:at,:at)
    ON CONFLICT(asset) DO UPDATE SET lastObserved=excluded.lastObserved,forgotten=0
    WHERE lastObserved IS NULL OR excluded.lastObserved>lastObserved`);
  const saveVisibility = writer.prepare(`INSERT INTO store_market_list(asset,firstSeen,lastObserved,visibility,staleSince)
    SELECT :asset,:at,:lastObserved,:visibility,:staleSince
    ${deferred ? 'WHERE :at=segment_price_at(:asset)' : 'FROM prices WHERE asset=:asset AND at=:at'}
    ON CONFLICT(asset) DO UPDATE SET lastObserved=max(coalesce(lastObserved,0),excluded.lastObserved),
    forgotten=CASE WHEN excluded.lastObserved>coalesce(lastObserved,0) THEN 0 ELSE forgotten END,
    visibility=excluded.visibility,staleSince=excluded.staleSince
    WHERE lastObserved IS NULL OR excluded.lastObserved>lastObserved
      OR (visibility,staleSince) IS NOT (excluded.visibility,excluded.staleSince)`);
  const projected = yield* marketProjection(db, activity, saveVisibility);
  const priceListeners = new Set();
  let watchingPrices = false, priceRevision = 0;
  function priceChanged(asset) {
    priceRevision++;
    for (const listener of priceListeners) listener(asset);
    return null;
  }
  function watchPriceChanges(listener) {
    if (!watchingPrices) {
      writer.function('notify_book_price_change', priceChanged);
      // Include direct SQL writes and foreign-key cascades on the store writer.
      writer.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS book_price_insert AFTER INSERT ON main.prices
          BEGIN SELECT notify_book_price_change(new.asset); END;
        CREATE TEMP TRIGGER IF NOT EXISTS book_price_update AFTER UPDATE ON main.prices
          BEGIN
            SELECT notify_book_price_change(old.asset) WHERE old.asset IS NOT new.asset;
            SELECT notify_book_price_change(new.asset);
          END;
        CREATE TEMP TRIGGER IF NOT EXISTS book_price_delete AFTER DELETE ON main.prices
          BEGIN SELECT notify_book_price_change(old.asset); END;
        CREATE TEMP TRIGGER IF NOT EXISTS book_asset_delete AFTER DELETE ON main.assets
          BEGIN SELECT notify_book_price_change(old.id); END;
        CREATE TEMP TRIGGER IF NOT EXISTS book_visibility_update
          AFTER UPDATE OF visibility,staleSince ON main.store_market_list
          WHEN (new.visibility,new.staleSince) IS NOT (old.visibility,old.staleSince)
          BEGIN SELECT notify_book_price_change(new.asset); END;
        CREATE TEMP TRIGGER IF NOT EXISTS book_visibility_insert AFTER INSERT ON main.store_market_list
          WHEN new.visibility<>'unconfirmed' OR new.staleSince IS NOT NULL
          BEGIN SELECT notify_book_price_change(new.asset); END;
        CREATE TEMP TRIGGER IF NOT EXISTS book_visibility_delete AFTER DELETE ON main.store_market_list
          BEGIN SELECT notify_book_price_change(old.asset); END;`);
      watchingPrices = true;
    }
    priceListeners.add(listener);
    return () => priceListeners.delete(listener);
  }
  let book;
  ranks.bookRank = asset => book?.published ? book.ranks.get(asset) : undefined;
  const bookPrice = asset => book?.published && book.prices.get(asset);
  if (projected) {
    reader.function('segment_visibility', (asset, saved) => bookPrice(asset)?.visibility ?? projected.get(asset)?.visibility?.visibility ?? saved);
    const classifyStale = (asset, saved) => {
      const pending = bookPrice(asset) ?? projected.get(asset)?.visibility;
      return pending ? pending.staleSince : saved;
    };
    reader.function('segment_stale_since', classifyStale);
    writer.function('segment_stale_since', classifyStale);
    const activeAt = (asset, lastObserved) => {
      const pending = projected.get(asset);
      return Math.max(bookPrice(asset)?.at ?? -1, pending?.activity ?? -1, pending?.visibility?.lastObserved ?? -1, lastObserved ?? -1);
    };
    reader.function('segment_market_active', (asset, lastObserved) => Number(activeAt(asset, lastObserved) > (lastObserved ?? -1)));
    writer.function('segment_market_activity', activeAt);
  }
  const projectedVisibility = projected ? 'segment_visibility(a.id,s.visibility)' : 's.visibility';
  const projectedStale = projected ? 'segment_stale_since(a.id,s.staleSince)' : 's.staleSince';
  const atPrice = priceColumn('at');
  const expired = `${atPrice} < list_clock.now - ${MARKET_POLICY.maxPriceAge}`;
  const visibility = `CASE WHEN ${atPrice} IS NULL THEN 'unconfirmed' WHEN ${expired} THEN 'stale'
    ELSE coalesce(${projectedVisibility},'unconfirmed') END`;
  const staleSince = `CASE WHEN ${atPrice} IS NULL THEN NULL WHEN ${expired}
    THEN min(coalesce(${projectedStale},${atPrice}+${MARKET_POLICY.maxPriceAge}),${atPrice}+${MARKET_POLICY.maxPriceAge})
    ELSE ${projectedStale} END`;
  const effectiveRank = deferred ? 'segment_asset_rank(a.id,a.rank)' : sorts.rank;
  const assetColumns = deferred
    ? `a.id,a.chain,a.address,a.symbol,a.name,a.category,${effectiveRank} AS rank,a.views,a.kind`
    : 'a.*';
  const priceColumns = ['price','priceReal','at','change1h','change24h','change7d','volume24h','marketCap',
    'fdv','trust','agents','exchanges','trending','floor','floorCurrency'];
  const columns = `${assetColumns}, ${priceColumns.map(name => priceColumn(name) + ' AS ' + name).join(',')},
    ${visibility} AS visibility, ${staleSince} AS staleSince`;
  const hasMoveAlerts = writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='api_move_alerts'").get();
  const protectedAsset = `a.id IN (SELECT asset FROM watchlist UNION SELECT asset FROM portfolio
    UNION SELECT asset FROM alerts ${hasMoveAlerts ? 'UNION SELECT asset FROM api_move_alerts' : ''})`;
  const retained = `(coalesce(s.forgotten,0)=0
    ${projected ? 'OR segment_market_active(a.id,s.lastObserved)' : ''} OR ${protectedAsset})`;
  const observed = projected ? 'segment_market_activity(asset,coalesce(lastObserved,firstSeen))' : 'coalesce(lastObserved,firstSeen)';
  const forget = writer.prepare(`UPDATE store_market_list SET forgotten=1 WHERE forgotten=0 AND ${observed}<=?
    AND asset NOT IN (SELECT a.id FROM assets a WHERE ${protectedAsset})`);
  const member = reader.prepare(`SELECT ${retained} AS kept FROM assets a
    LEFT JOIN store_market_list s ON s.asset=a.id WHERE a.id=?`);
  const forgetCutoff = reader.prepare("SELECT value FROM settings WHERE key='store:market-forget-before'");
  const saveCutoff = writer.prepare(`INSERT INTO settings(key,value) VALUES ('store:market-forget-before',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);

  const assetWrite = writer.prepare(`INSERT INTO assets(id, chain, address, symbol, name, category, rank, kind)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET symbol=excluded.symbol,
    name=excluded.name, category=excluded.category, kind=excluded.kind${deferred ? '' : ', rank=excluded.rank'}
    WHERE (symbol,name,category,kind${deferred ? '' : ',rank'})
      IS NOT (excluded.symbol,excluded.name,excluded.category,excluded.kind${deferred ? '' : ',excluded.rank'})`);
  const marketFields = ['kind','exchange','chain','base','quote','instrument','volume24h','funding','openInterest','oiChange24h'];
  const insertMarket = writer.prepare(`INSERT INTO markets(id,${marketFields}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const existingMarket = writer.prepare('SELECT * FROM markets WHERE id=?');
  const updateMarkets = new Map();
  function updateMarket(id, current, fields, values) {
    const changed = fields.filter((field, i) => current[field] !== values[i]);
    if (!changed.length) return 0;
    const columns = changed.join(',');
    let update = updateMarkets.get(columns);
    if (!update) {
      // SQLite can dirty a secondary index whenever its columns appear in SET.
      // Name just the changed fields, including for base-only CEX rebindings.
      const setters = changed.map(field => field + '=?').join(',');
      const placeholders = changed.map(() => '?').join(',');
      update = writer.prepare(`UPDATE markets SET ${setters} WHERE id=? AND
        (${columns}) IS NOT (${placeholders})`);
      if (updateMarkets.size >= 64) updateMarkets.delete(updateMarkets.keys().next().value);
      updateMarkets.set(columns, update);
    }
    const bindings = changed.map(field => values[fields.indexOf(field)]);
    return update.run(...bindings, id, ...bindings).changes;
  }
  const link = writer.prepare('INSERT INTO asset_markets VALUES (?,?) ON CONFLICT DO NOTHING');
  const asset = reader.prepare('SELECT ' + columns + joined + ' WHERE a.id = ?');
  const view = writer.prepare('UPDATE assets SET views = views + 1 WHERE id = ?');
  const market = reader.prepare('SELECT * FROM markets WHERE id = ?');
  const linked = reader.prepare(`SELECT m.* FROM asset_markets am JOIN markets m ON m.id=am.market
    WHERE am.asset=? ORDER BY m.id`);
  const price = reader.prepare('SELECT * FROM prices WHERE asset = ?');
  const visibilityState = projected && writer.prepare(`SELECT s.lastObserved,s.visibility,s.staleSince
    FROM store_market_list s WHERE s.asset=?`);
  const activityState = projected && writer.prepare('SELECT lastObserved FROM store_market_list WHERE asset=?');
  const prefixSearch = reader.prepare(`SELECT ` + columns + joined + ` WHERE a.id IN (
    SELECT id FROM assets WHERE symbol LIKE ? ESCAPE '!'
    UNION SELECT id FROM assets WHERE name LIKE ? ESCAPE '!'
    UNION SELECT id FROM assets WHERE address GLOB ?
    UNION SELECT id FROM assets WHERE id GLOB ?
    ) AND ${retained} ORDER BY ${effectiveRank} NULLS LAST, a.id LIMIT ? OFFSET ?`);

  function selection(options) {
    const { tab = 'all', chain, category, trust } = options;
    if (!Object.hasOwn(tabs, tab)) throw new RangeError('Unknown markets tab');
    const where = [tabs[tab], retained];
    if (options.categorized) where.push('a.category IS NOT NULL');
    const params = [];
    for (const [column, value] of [['a.chain', chain], ['a.category', category], [priceColumn('trust'), trust]]) {
      if (value != null) { where.push(column + ' = ?'); params.push(value); }
    }
    return { filter: ' WHERE ' + where.join(' AND '), params };
  }
  function visibleFilter(options) {
    return options.include === 'hidden' || ['watch', 'nfts'].includes(options.tab) ? '' : ` AND ${visibility}='live'`;
  }
  const recent = `SELECT asset FROM main.prices WHERE at>=?-${MARKET_POLICY.maxPriceAge}` + (deferred ?
    ` UNION SELECT asset FROM price_buffer.price_deltas WHERE at>=?-${MARKET_POLICY.maxPriceAge}
      UNION SELECT asset FROM price_buffer.book_prices WHERE segment_book_prices() AND at>=?-${MARKET_POLICY.maxPriceAge}` : '');
  const recentAssets = assetsAt('?', recent);
  // Most rows on an established node are expired. Count the price b-tree and
  // subtract exceptions. Only recent prices need a visibility lookup per row.
  const deltaCounts = `SELECT d.asset,d.at FROM price_buffer.price_deltas d WHERE NOT (
    segment_book_prices() AND EXISTS (SELECT 1 FROM price_buffer.book_prices b WHERE b.asset=d.asset))
    UNION ALL SELECT b.asset,b.at FROM price_buffer.book_prices b WHERE segment_book_prices()`;
  const defaultCounts = reader.prepare(`WITH excluded AS MATERIALIZED (
    SELECT id,0 AS forgotten FROM main.assets WHERE kind='nft'
    UNION ALL SELECT a.id,1 FROM store_market_list s INDEXED BY store_market_forgotten CROSS JOIN main.assets a ON a.id=s.asset
      WHERE s.forgotten<>0 AND a.kind='token' AND NOT ${retained}
  ), ${deferred ? `overlap AS MATERIALIZED (
    SELECT coalesce(?, (SELECT count(d.at) - count(p.at) FROM (${deltaCounts}) d
      JOIN main.assets a ON a.id=d.asset LEFT JOIN main.prices p ON p.asset=d.asset)) AS adjustment
  ), ` : ''}totals AS (
    SELECT (SELECT count(*) FROM main.assets WHERE kind='token') -
      (SELECT count(*) FROM excluded WHERE forgotten=1) AS assets,
      (SELECT count(*) FROM main.prices) ${deferred ? '+ (SELECT adjustment FROM overlap)' : ''} - (
        SELECT count(${atPrice}) FROM excluded x LEFT JOIN main.prices p ON p.asset=x.id
        ${deferred ? 'LEFT JOIN price_buffer.price_deltas d ON d.asset=x.id ' + joinBookPrices('x.id') : ''}
      ) AS priced
  ), states AS (
    SELECT ${visibility} AS state,count(*) AS n ${recentAssets}
    WHERE ${atPrice} >= list_clock.now - ${MARKET_POLICY.maxPriceAge}
      AND a.id NOT IN (SELECT id FROM excluded) GROUP BY state
  ) SELECT assets, priced, ${deferred ? '(SELECT adjustment FROM overlap) AS adjustment,' : ''}
    coalesce((SELECT n FROM states WHERE state='live'),0) AS live,
    coalesce((SELECT n FROM states WHERE state='dust'),0) AS dust,
    coalesce((SELECT n FROM states WHERE state='unconfirmed'),0) AS unconfirmed FROM totals`);
  // Scope the inputs to the existing summary projections. Filtering their finished groups
  // would leave hidden members in category caps, chain turnover and pool counts.
  function summaryList(tab, options) {
    const now = integer(options.now ?? clock(), 'now');
    const all = options.include === 'hidden';
    let sources;
    if (tab === 'categories' || tab === 'chains') {
      const eligible = `eligible AS (SELECT a.id ${assetsAt(now)} WHERE a.kind='token' AND ${retained}${visibleFilter(options)})`;
      if (tab === 'categories') {
        sources = eligible + ', assets AS (SELECT * FROM main.assets WHERE id IN eligible)';
      } else {
        sources = eligible + `, admitted AS (SELECT id FROM main.markets WHERE base IN eligible
          UNION SELECT market FROM asset_markets WHERE asset IN eligible),
          markets AS (SELECT * FROM main.markets WHERE id IN admitted),
          pools AS (SELECT * FROM main.pools WHERE 'dex:'||chain||':'||pool IN admitted
          ${all ? "OR 'dex:'||chain||':'||pool NOT IN (SELECT id FROM main.markets)" : ''})`;
      }
    } else if (!all) {
      const recent = `(${evidence ? `segment_market_recent(m.id,${now - MARKET_POLICY.maxPriceAge}) OR ` : ''}
        EXISTS (SELECT 1 FROM obs WHERE market=m.id
        AND srcTs>=${now - MARKET_POLICY.maxPriceAge - OBS_SPAN_MS}
        AND coalesce(lastTs,srcTs)>=${now - MARKET_POLICY.maxPriceAge}))`;
      if (tab === 'new') sources = `pools AS (SELECT * FROM main.pools WHERE firstSeen>=${now - MARKET_POLICY.maxNewAge})`;
      if (tab === 'derivatives') sources = `markets AS (SELECT m.* FROM main.markets m WHERE ${recent})`;
      if (tab === 'exchanges') sources = `recent_venues AS (
        SELECT v.exchange FROM main.markets v WHERE v.exchange IS NOT NULL GROUP BY v.exchange
        HAVING EXISTS (SELECT 1 FROM main.markets m WHERE m.exchange=v.exchange AND ${recent})
      ), markets AS (SELECT * FROM main.markets WHERE exchange IN recent_venues)`;
    }
    const source = sources ? { prepare: sql => reader.prepare('WITH ' + sources + ' ' + sql) } : reader;
    return summaryRows(source, tab, { ...options, now });
  }
  /** The Markets screen lists assets. Use marketsForAsset for trading pairs. */
  function listMarkets(options = {}) {
    let { tab = 'all', sort, order } = options;
    if (isSummaryTab(tab)) return summaryList(tab, options);
    if (tab === 'nfts' && sort === 'floor') sort = 'price';
    sort ??= tab === 'trending' ? 'trending' : ['gainers', 'losers'].includes(tab) ? 'change24h' : 'rank';
    order ??= ['rank', 'symbol', 'name'].includes(sort) || (tab === 'losers' && sort === 'change24h') ? 'asc' : 'desc';
    if (!Object.hasOwn(sorts, sort) || !['asc', 'desc'].includes(order)) throw new RangeError('Unknown markets sort');
    const { filter, params } = selection(options);
    const now = options.now ?? clock(), visible = visibleFilter(options);
    // Both layers can admit a recent price. The ordinary visibility check
    // still arbitrates a projected replacement or tombstone.
    const source = visible ? recentAssets : joined;
    const times = visible ? (deferred ? [now, now, now, now] : [now, now]) : [now];
    return reader.prepare('SELECT ' + columns + source + filter + visible + ' ORDER BY ' +
      (sort === 'rank' ? effectiveRank : sorts[sort]) + ' ' + order +
      ' NULLS LAST, a.id LIMIT ? OFFSET ?').all(...times, ...params, ...page(options));
  }

  function priceValues({ asset, price, at, change1h = null, change24h = null, change7d = null,
    volume24h = null, marketCap = null, fdv = null, trust = null, agents = null, exchanges = null, trending = null,
    floor = null, floorCurrency = null }) {
    return [asset, decimal(price), integer(at, 'at'), change1h, change24h, change7d,
      volume24h, marketCap, fdv, trust, agents, exchanges, trending, floor === null ? null : decimal(floor, 'floor'), floorCurrency];
  }
  function writePrice(entry, replace) {
    const { asset, at, visibility = 'unconfirmed', staleSince = null } = entry;
    foldBookPrice(asset);
    const row = priceValues(entry);
    if (replace && !snapshots) removeNewerPrice.run(asset, at);
    if (projected) {
      let { changes, at: priceAt } = snapshots.save(row, replace);
      if (changes) {
        const revision = priceRevision + 1;
        priceChanged(asset);
        if (priceRevision !== revision) priceAt = snapshots.get(asset)?.at;
      }
      if (priceAt !== at) return changes;
      const pending = projected.get(asset), prior = pending?.visibility ?? visibilityState.get(asset) ?? {};
      const lastObserved = Math.max(prior.lastObserved ?? -1, pending?.activity ?? -1);
      if (prior.visibility !== visibility || prior.staleSince !== staleSince || at > lastObserved) {
        projected.set(asset, { visibility: { asset, at, visibility, staleSince, lastObserved: Math.max(at, lastObserved) } });
        if (!changes) priceChanged(asset);
        return 1;
      }
      return changes;
    }
    const changes = savePrice.run(...row).changes;
    const classified = saveVisibility.run({ asset, at, lastObserved: at, visibility, staleSince }).changes;
    return changes || classified;
  }

  function removeCurrentPrice(asset) {
    foldBookPrice(asset);
    if (!snapshots) return removePrice.run(asset).changes;
    const changed = snapshots.remove(asset);
    if (changed) priceChanged(asset);
    return changed;
  }

  function foldBookPrice(asset) {
    if (!book?.published || !book.prices.has(asset)) return;
    const entry = book.prices.get(asset);
    book.prices.delete(asset);
    snapshots.removeBookPrice(asset);
    db.onRollback(() => {
      book.prices.set(asset, entry);
      snapshots.prepareBookPrice(asset, entry && priceValues(entry));
    });
    if (!entry) removeCurrentPrice(asset);
    else if (snapshots.registered(asset)) writePrice(entry, true);
  }

  function foldBookRank(asset) {
    if (!book?.published || !book.ranks.has(asset)) return;
    const rank = book.ranks.get(asset);
    book.ranks.delete(asset);
    db.onRollback(() => book.ranks.set(asset, rank));
    ranks.set(asset, rank);
  }

  // Stage validated prices and ranks privately. A single publication flag exposes
  // a complete rebuild. Subsequent transactions fold it into the usual journals;
  // an independent write first folds its own asset, so it always wins in order.
  function stageBook() {
    if (book) throw new Error('A price book is already staged');
    const prices = new Map(), pendingRanks = new Map();
    const staged = book = { published: false, prices, ranks: pendingRanks };
    return {
      price(asset, entry) {
        snapshots.prepareBookPrice(asset, entry && priceValues(entry));
        prices.set(asset, entry);
      },
      unprice(asset) {
        if (prices.delete(asset)) snapshots.removeBookPrice(asset);
      },
      rank(asset, rank) { pendingRanks.set(asset, rank); },
      unrank(asset) { pendingRanks.delete(asset); },
      publish() {
        staged.published = true;
        snapshots.publishBook(true);
      },
      *finish() {
        if (book !== staged) return;
        if (staged.published) {
          yield* writeSlices(prices.keys(), transaction, foldBookPrice);
          yield* writeSlices(pendingRanks.keys(), transaction, foldBookRank);
        } else {
          yield* writeSlices(prices.keys(), transaction, asset => snapshots.removeBookPrice(asset));
        }
        snapshots.publishBook(false);
        book = undefined;
      },
    };
  }

  /** Install the engine clock and extend the store's existing prune transaction once per open store. */
  function* trackMarketActivitySteps(now, onPrune, sliced = true) {
    clock = now;
    if (tracking) return;
    // A legacy asset may have raw observations without a convertible USD snapshot. Seed its
    // activity once, before raw history rolls off. A registry refresh never renews this timestamp.
    const missing = scope => `SELECT a.id FROM assets a WHERE ${scope}
      NOT EXISTS (SELECT 1 FROM store_market_list s WHERE s.asset=a.id)`;
    const backfill = scope => writer.prepare(`WITH missing AS MATERIALIZED (${missing(scope)}),
      observations AS MATERIALIZED (
        SELECT m.base,m.quote,(SELECT max(coalesce(lastTs,srcTs)) FROM obs WHERE market=m.id) AS at
        FROM markets m WHERE m.base IN missing OR m.quote IN missing
      ), evidence AS (
        SELECT asset,at FROM prices WHERE asset IN missing UNION ALL
        SELECT base,at FROM observations WHERE base IN missing AND at IS NOT NULL UNION ALL
        SELECT quote,at FROM observations WHERE quote IN missing AND at IS NOT NULL
      ), latest AS (SELECT asset,max(at) AS at FROM evidence GROUP BY asset)
      INSERT OR IGNORE INTO store_market_list(asset,firstSeen,lastObserved)
      SELECT a.id,?,l.at FROM missing a LEFT JOIN latest l ON l.asset=a.id`);
    // The engine schema indexes both sides, so each page queries just its missing assets' markets.
    const indexed = sliced && writer.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='index'
      AND name IN ('engine_base_markets','engine_quote_markets')`).get().n === 2;
    if (indexed) {
      const pageEnd = writer.prepare(`SELECT max(rowid) AS last FROM (
        SELECT rowid FROM assets WHERE rowid>? ORDER BY rowid LIMIT 512)`);
      const scope = 'a.rowid>? AND a.rowid<=? AND ';
      const hasMissing = writer.prepare(missing(scope) + ' LIMIT 1');
      const fill = backfill(scope);
      let at;
      for (let after = -Infinity; ;) {
        const { last } = pageEnd.get(after);
        if (last == null) break;
        if (hasMissing.get(after, last)) fill.run(after, last, at ??= clock());
        after = last;
        yield;
      }
    } else if (writer.prepare(missing('') + ' LIMIT 1').get()) backfill('').run(clock());
    tracking = true;
    onPrune((db, { now }) => {
      const cutoff = now - MARKET_POLICY.forgetAfter;
      forget.run(cutoff);
      saveCutoff.run(String(cutoff));
    });
  }

  return {
    trackMarketActivity(now, onPrune) { finishSteps(trackMarketActivitySteps(now, onPrune, false)); },
    trackMarketActivitySteps,
    recordMarketActivity(asset, at) {
      if (!projected) { activity.run({ asset, at }); return; }
      const pending = projected.get(asset);
      const observed = Math.max(pending?.activity ?? -1, pending?.visibility?.lastObserved ?? -1);
      if (at > observed && at > (activityState.get(asset)?.lastObserved ?? -1)) projected.set(asset, { activity: at });
    },
    /** A New discovery can precede registration. Use its first local sighting until a market is registered. */
    retainedDiscoveries(rows) {
      const saved = forgetCutoff.get();
      if (!saved) return rows;
      const cutoff = Number(saved.value);
      return rows.filter(row => member.get(row.asset)?.kept ?? row.firstSeen > cutoff);
    },
    *scanMarketRows(options = {}) {
      const { filter, params } = selection(options);
      // Seek into assets before looking up projected prices or applying tab
      // filters. Even a tab with no matches advances by a bounded page.
      const size = 256;
      const scope = options.tab === 'watch' ? 'SELECT asset AS id FROM main.watchlist' : 'SELECT id FROM main.assets';
      const page = scope + ' WHERE id>? ORDER BY id LIMIT ' + size;
      const scan = reader.prepare(`WITH page AS MATERIALIZED (${page})
        SELECT ${columns}, (${filter.slice(7)}) AS matches ${assetsAt('?', 'SELECT id AS asset FROM page')}
        ORDER BY a.id`);
      const now = options.now ?? clock();
      let after = '';
      for (;;) {
        // Tab predicates appear in SELECT, before the placeholders in FROM.
        const rows = scan.all(after, ...params, now);
        for (const { matches, ...row } of rows) if (matches) yield row;
        if (rows.length < size) break;
        after = rows.at(-1).id;
        yield;
      }
    },
    *retainedDiscoverySteps(rows) {
      const saved = forgetCutoff.get();
      if (!saved) return rows;
      const cutoff = Number(saved.value), kept = [];
      for (const row of rows) {
        if (member.get(row.asset)?.kept ?? row.firstSeen > cutoff) kept.push(row);
        yield;
      }
      return kept;
    },
    rankedAssetIds(options = {}, ids) {
      const { filter, params } = selection(options);
      const visible = visibleFilter(options), now = options.now ?? clock();
      const source = ids ? assetsAt('?', 'SELECT DISTINCT value AS asset FROM json_each(?)') : visible ? recentAssets : joined;
      const input = ids ? [JSON.stringify([...ids]), now] : visible ? (deferred ? [now, now, now, now] : [now, now]) : [now];
      return new Set(reader.prepare('SELECT a.id' + source + filter + visible)
        .all(...input, ...params).map(r => r.id));
    },
    marketCounts(options = {}) {
      const { tab = 'all', categorized, chain, category, trust } = options;
      if (tab === 'all' && !categorized && chain == null && category == null && trust == null) {
        const now = options.now ?? clock();
        const { assets, priced, live, dust, unconfirmed } = snapshots ?
          snapshots.countWithAdjustment(delta => defaultCounts.get(delta, now, now, now, now)) : defaultCounts.get(now, now);
        return { total: options.include === 'hidden' ? assets : live,
          hidden: { stale: priced - live - dust - unconfirmed, unconfirmed: assets - priced + unconfirmed, dust } };
      }
      const { filter, params } = selection(options);
      const hidden = { stale: 0, unconfirmed: 0, dust: 0 };
      const defaultFilter = visibleFilter({ tab: options.tab });
      const showAll = !defaultFilter || options.include === 'hidden';
      let total = 0;
      for (const row of reader.prepare(`SELECT ${visibility} AS state,count(*) AS n` + joined + filter + ' GROUP BY state').all(options.now ?? clock(), ...params)) {
        if (defaultFilter && row.state !== 'live') hidden[row.state] = row.n;
        if (row.state === 'live' || showAll) total += row.n;
      }
      return { total, hidden };
    },
    /** Identity is chain:address. Registry refreshes retain local view counts. */
    upsertAsset({ id, symbol, name, category = null, rank = null, kind = 'token' }) {
      const colon = typeof id === 'string' ? id.indexOf(':') : -1;
      if (colon < 1 || colon === id.length - 1) throw new TypeError('Expected chain:address asset id');
      assetWrite.run(id, id.slice(0, colon), id.slice(colon + 1), symbol, name, category, rank, kind);
      if (deferred) { foldBookRank(id); ranks.set(id, rank); }
      if (tracking) register.run(id, clock());
    },
    getAsset: (id, now = clock()) => asset.get(now, id),
    recordView: id => view.run(id).changes,
    effectiveAssetRank: ranks.get,
    setAssetRank(asset, rank) { foldBookRank(asset); return ranks.set(asset, rank); },
    flushAssetRanks: ranks.materialize,
    flushMarketProjection(maxRows) { projected?.materialize(maxRows); },
    upsertMarket({ id, kind, exchange = null, chain = null, base, quote, instrument = 'spot',
      volume24h = null, funding = null, openInterest = null, oiChange24h = null }) {
      const values = [kind, exchange, chain, base, quote, instrument, volume24h, funding, openInterest, oiChange24h];
      const write = () => {
        const current = existingMarket.get(id);
        if (current) updateMarket(id, current, marketFields, values);
        else insertMarket.run(id, ...values);
      };
      if (inTransaction()) write();
      else transaction(write);
    },
    rebindMarketPair(id, base, quote) {
      const write = () => {
        const current = existingMarket.get(id);
        return current ? updateMarket(id, current, ['base','quote'], [base, quote]) : 0;
      };
      return inTransaction() ? write() : transaction(write);
    },
    getMarket: id => market.get(id),
    linkAssetMarket: (asset, market) => link.run(asset, market).changes,
    marketsForAsset: id => linked.all(id),
    /** Replace the current USD snapshot only if it is at least as recent. */
    upsertPrice(row, { replace = false } = {}) {
      return transaction(() => writePrice(row, replace));
    },
    upsertPrices(rows, { replace = false } = {}) {
      return transaction(() => {
        let changed = 0;
        for (const row of rows) changed += writePrice(row, replace);
        return changed;
      });
    },
    watchPriceChanges,
    removePrice: asset => inTransaction() ? removeCurrentPrice(asset) : transaction(() => removeCurrentPrice(asset)),
    stageBook: deferred && stageBook,
    clearPriceMarketCap(asset) {
      const clear = () => {
        foldBookPrice(asset);
        if (!snapshots) return clearMarketCap.run(asset).changes;
        const changed = snapshots.clearMarketCap(asset);
        if (changed) priceChanged(asset);
        return changed;
      };
      return inTransaction() ? clear() : transaction(clear);
    },
    flushPriceProjection() { snapshots?.materialize(); },
    getPrice: id => price.get(id),
    listMarkets,
    movers({ direction = 'gainers', ...options } = {}) {
      if (!['gainers', 'losers'].includes(direction)) throw new RangeError('Unknown movers direction');
      return listMarkets({ ...options, tab: direction });
    },
    searchAssets(prefix, paging) {
      if (typeof prefix !== 'string') throw new TypeError('Expected a search prefix');
      if (!prefix) return [];
      const pattern = prefix.replace(/[!%_]/gu, '!$&') + '%';
      // EVM ids use lowercase hex. Other address alphabets can distinguish letter case.
      const canonical = prefix.replace(/(^|:)0x[\da-f]*/giu, part => part.toLowerCase());
      const glob = canonical.replace(/[?*\[]/gu, char => '[' + char + ']') + '*';
      return prefixSearch.all(clock(), pattern, pattern, glob, glob, ...page(paging));
    },
  };
}
