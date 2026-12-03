const HOUR = 3_600_000;
// Reading a day of evidence for every related market (a quote asset relates to thousands) held the main thread
// ~5 s per request (11-30 profile). Yield between markets once this much time has passed.
export const COVERAGE_SLICE_MS = 15;
// The hourly agent routine asks for coverage and the focus list (which includes coverage of every focused asset) in one
// run; a large node spent ~20 s of main-thread time per run re-reading the same day of evidence (owner node 12-03).
export const COVERAGE_ACTIVITY_TTL_MS = 5 * 60_000;
const COVERAGE_ACTIVITY_KEEP = 256;

/** Local evidence only. A reporter is a distinct signing identity seen by this node. */
export function coverageReader(engine) {
  const { reader, evidence } = engine.store;
  const related = `WITH related(id) AS (SELECT market FROM asset_markets WHERE asset=$asset
    UNION SELECT id FROM markets WHERE quote=$asset) `;
  const activity = reader.prepare(related + `SELECT count(DISTINCT o.reporter) AS day,
    count(DISTINCT CASE WHEN o.srcTs>=$hour THEN o.reporter END) AS hour,
    count(CASE WHEN o.reporter=$own THEN 1 END) AS localSamples,
    max(CASE WHEN o.reporter=$own THEN o.srcTs END) AS localAt,
    max(CASE WHEN o.reporter<>$own THEN o.srcTs END) AS peerAt,
    count(DISTINCT m.exchange) AS observedVenues
    FROM related a JOIN markets m ON m.id=a.id CROSS JOIN obs o ON o.market=m.id
    WHERE o.srcTs BETWEEN $day AND $now`);
  const latest = reader.prepare(related + `SELECT max((SELECT max(srcTs) FROM obs WHERE market=a.id AND srcTs<=$now)) AS at
    FROM related a`);
  const relatedMarkets = evidence && reader.prepare(related +
    'SELECT m.id,m.exchange FROM related a JOIN markets m ON m.id=a.id');
  const legacyActivity = evidence && reader.prepare(related + `SELECT o.reporter,m.exchange,count(*) AS n,max(o.srcTs) AS at
    FROM related a JOIN markets m ON m.id=a.id CROSS JOIN obs o ON o.market=m.id
    WHERE o.srcTs BETWEEN $day AND $now GROUP BY o.reporter,m.exchange`);
  const hasLegacySpan = evidence && reader.prepare('SELECT 1 FROM obs WHERE id=?');
  const markets = reader.prepare(related + `SELECT m.exchange AS venue,count(*) AS markets,
    sum(m.kind='dex') AS pools FROM related a JOIN markets m ON m.id=a.id GROUP BY m.exchange ORDER BY m.exchange`);
  const poolList = reader.prepare(related + `SELECT m.id AS market,m.exchange AS venue FROM related a
    JOIN markets m ON m.id=a.id WHERE m.kind='dex' ORDER BY m.id LIMIT 50`);
  const history = reader.prepare('SELECT min(ts) AS first,max(ts) AS last,count(*) AS bars FROM candles WHERE asset=?');
  const logo = reader.prepare('SELECT l.sha FROM engine_logos l JOIN engine_logo_images i USING(sha) WHERE l.ref=? AND l.url=?');
  async function combinedActivity(asset, own, now) {
    const day = now - 24 * HOUR, hour = now - HOUR;
    const dayReporters = new Set(), hourReporters = new Set(), venues = new Set();
    let localSamples = 0, localAt = null, peerAt = null;
    function record(reporter, exchange, n, at) {
      dayReporters.add(reporter);
      if (at >= hour) hourReporters.add(reporter);
      if (exchange !== null) venues.add(exchange);
      if (reporter === own) {
        localSamples += n;
        localAt = Math.max(localAt ?? 0, at);
      } else {
        peerAt = Math.max(peerAt ?? 0, at);
      }
    }
    for (const { reporter, exchange, n, at } of legacyActivity.iterate({ asset, day, now })) {
      record(reporter, exchange, n, at);
    }
    let sliceAt = performance.now();
    for (const { id, exchange } of relatedMarkets.all({ asset })) {
      if (performance.now() - sliceAt >= COVERAGE_SLICE_MS) {
        await new Promise(resolve => setImmediate(resolve));
        sliceAt = performance.now();
      }
      const spans = new Set();
      function include(row) {
        if (row.firstTs < day || row.firstTs > now || spans.has(row.span)) return;
        spans.add(row.span);
        if (row.span < 0 || !hasLegacySpan.get(row.span)) record(row.reporter, exchange, 1, row.firstTs);
      }
      // One market can hold a day of heavy evidence: yield inside it too (12-03: 1-3 s stalls within one market).
      let rows = 0;
      for (const row of evidence.rawRows(id, day, now)) {
        include(row);
        if (++rows % 64 === 0 && performance.now() - sliceAt >= COVERAGE_SLICE_MS) {
          await new Promise(resolve => setImmediate(resolve));
          sliceAt = performance.now();
        }
      }
      for (const row of evidence.latestByMarket(id) ?? []) include(row);
    }
    return { day: dayReporters.size, hour: hourReporters.size, localSamples, localAt, peerAt, observedVenues: venues.size };
  }
  const activityCache = new Map();
  async function cachedActivity(asset, own, now) {
    const hit = activityCache.get(asset);
    if (hit && now >= hit.at && now - hit.at < COVERAGE_ACTIVITY_TTL_MS) return hit.value;
    const value = await combinedActivity(asset, own, now);
    activityCache.delete(asset);
    if (activityCache.size >= COVERAGE_ACTIVITY_KEEP) activityCache.delete(activityCache.keys().next().value);
    activityCache.set(asset, { at: now, value });
    return value;
  }
  return async function coverage(asset) {
    const now = engine.clock(), own = engine.transport.publicKey;
    const { day, hour, localSamples, localAt, peerAt, observedVenues } = evidence ?
      await cachedActivity(asset, own, now) : activity.get({ asset, own, hour: now - HOUR, day: now - 24 * HOUR, now });
    const token = engine.registry.assets.get(asset);
    let lastAt = latest.get({ now, asset }).at;
    if (evidence && (localAt !== null || peerAt !== null)) lastAt = Math.max(lastAt ?? 0, localAt ?? 0, peerAt ?? 0);
    const venues = markets.all({ asset });
    const { first, last, bars } = history.get(asset);
    const nameResolved = engine.names.display(asset)?.nameStatus === 'resolved';
    const ref = 'asset:' + asset, source = engine.logos.resolve(ref);
    const hasLogo = !!(source && logo.get(ref, source));
    const family = engine.registry.chains.get(asset.split(':', 1)[0])?.family;
    const pools = venues.reduce((sum, v) => sum + v.pools, 0);
    const totalKnown = token?.totalSupply != null, circulatingKnown = token?.supply != null;
    const poolDiscovery = !asset.endsWith(':native') && (engine.evm.has(asset.split(':', 1)[0]) || family === 'solana');
    const adds = ['Increase local scheduling priority for matching markets'];
    if (!bars || last - first < 7 * 24 * HOUR) adds.push('Import missing hourly bars from supported venues');
    if (!nameResolved) adds.push('Resolve token metadata');
    if (!hasLogo && source) adds.push('Fetch the signed logo reference');
    if (!totalKnown) adds.push('Check supply where a reader is available');
    if (poolDiscovery) adds.push('Discover verified pools through the public token seeder');
    return { asset, registered: !!token, asOf: now, reporters: { lastHour: hour, lastDay: day },
      local: { observations24h: localSamples, lastAt24h: localAt }, peers: { lastAt24h: peerAt,
        reporters1h: hour - Number(localAt !== null && localAt >= now - HOUR), reporters24h: day - Number(localAt !== null) },
      venues, observedVenues24h: observedVenues, pools, poolsSeen: pools ? poolList.all({ asset }) : [],
      freshness: { lastAt, ageMs: lastAt == null ? null : now - lastAt },
      history: { firstAt: first, lastAt: last, bars, depthHours: bars ? (last - first) / HOUR : 0 },
      supplyKnown: totalKnown || circulatingKnown, totalSupplyKnown: totalKnown, circulatingSupplyKnown: circulatingKnown,
      nameResolved, logo: hasLogo, whatFocusWouldAdd: adds };
  };
}
