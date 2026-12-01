import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { comparisonHistory } from '../src/comparison-history.js';
import { RAW_AGE } from '../src/prune.js';
import { storeOpener } from './fixture.js';

const market = 'cex:test:ONE-USD';
const row = (srcTs, price = '1', extra = {}) => ({ market, reporter: 'self', srcTs, at: srcTs + 20, price, ...extra });
const register = (s, id = market) => s.upsertMarket({ id, kind: 'cex', base: 'gw:one', quote: 'fiat:USD' });
const quotes = s => s.observations({ market }).map(({ id, ...quote }) => quote);

test('segment spans preserve raw readers across legacy upgrade, rollback, flush and restart', t => {
  const open = storeOpener(t), clock = () => 1000;
  let legacy = open();
  register(legacy);
  legacy.insertObservations([row(100, '1.00', { bid: '0.9' }), row(110, '1', { bid: '0.9', baseVol24h: '7' })]);
  const old = quotes(legacy);
  legacy.close();
  let s = open({ segmented: true, clock });
  assert.deepEqual(quotes(s), old);
  const batch = [row(130, '1', { ask: '1.01' }), row(140, '1.000000000000000002'), row(120, '2')];
  assert.equal(s.insertObservations([...batch, row(110, '99')]), batch.length);
  assert.equal(s.nearestObservation(market, 'self', 125, 5).srcTs, 120, 'higher sequence breaks an equal distance');
  assert.equal(s.reportsSince('self', 140), batch.length);
  assert.throws(() => s.transaction(() => {
    s.insertObservations([row(160)]);
    assert.equal(s.nearestObservation(market, 'self', 160, 0).price, '1');
    throw Error('aborted');
  }), /aborted/);
  assert.equal(s.nearestObservation(market, 'self', 160, 0), undefined);
  assert.equal(s.reader.prepare('SELECT count(*) AS n FROM obs').get().n, 1);
  const live = quotes(s);
  assert.deepEqual(live.map(r => r.srcTs), [110, 120, 130, 140]);
  assert.equal(live[0].baseVol24h, null);
  assert.equal(s.nearestObservation(market, 'self', 110, 0).baseVol24h, null);
  s.close();
  s = open({ segmented: true, clock });
  assert.equal(s.reportsSince('self', 140), batch.length);
  assert.deepEqual(quotes(s), live);
  assert.equal(s.insertObservations(batch), 0);
});

test('burst frames share a sealed file and expiry unlinks it while retaining the latest quote', t => {
  const open = storeOpener(t);
  let now = 100_000;
  const options = { segmented: true, clock: () => now };
  let s = open(options);
  register(s);
  for (let batch = 0; batch < 14; batch++) {
    const start = now + batch * 400;
    assert.equal(s.insertObservations(Array.from({ length: 400 }, (_, i) => row(start + i, String(i + 1)))), 400);
  }
  const evidenceDir = s.file + '.evidence';
  assert.equal(readdirSync(evidenceDir).filter(name => name.endsWith('.tmp')).length, 1);
  assert.equal(s.nearestObservation(market, 'self', now + 1, 0).price, '2');
  s.flushObservations();
  assert.equal(readdirSync(evidenceDir).filter(name => name.endsWith('.gq')).length, 1);
  assert.equal(s.reader.prepare('SELECT sum(reports) AS n FROM store_report_activity').get().n, 5600);

  now += RAW_AGE + 60_000;
  const wal = () => statSync(s.file + '-wal').size;
  const before = wal();
  s.prune({ sync: true, now });
  assert.deepEqual(readdirSync(evidenceDir), []);
  assert.ok(wal() - before < 64 * 1024, 'expiry only needs to persist the surviving latest quote');
  assert.equal(s.nearestObservation(market, 'self', 100_001, 0), undefined);
  assert.equal(s.nearestObservation(market, 'self', 105_599, 0).price, '400');
  s.close();
  s = open(options);
  assert.equal(s.nearestObservation(market, 'self', 105_599, 0).price, '400');
});

test('byte pressure can unlink full evidence while preserving late comparison prices', t => {
  const open = storeOpener(t), now = 200_000;
  const s = open({ segmented: true, clock: () => now });
  register(s);
  s.insertObservations([row(now - 10_000, '1.001'), row(now - 5000, '2')]);
  s.flushObservations();
  assert.ok(s.observationFileBytes() > 0);
  s.fitStorageBudget(1, now);
  assert.equal(s.observationFileBytes(), 0);
  assert.equal(s.nearestObservation(market, 'self', now - 10_000, 0).price, '1.001');
  assert.equal(s.nearestObservation(market, 'self', now - 10_000, 0, true).price, '1.001');
  assert.equal(s.insertObservations([row(now - 10_000, '3')]), 0);
});

test('legacy comparison packs expire logically on the first pass and are reclaimed in bounded writes', t => {
  const open = storeOpener(t), old = open();
  const expiredAt = 60_000, liveAt = 150_000, now = RAW_AGE + liveAt;
  const prepareRows = at => Array.from({ length: 256 }, (_, i) =>
    row(at, '1', { reporter: 'peer-' + i, seq: i + 1 }));
  const archive = comparisonHistory(old.writer);
  old.transaction(() => {
    for (let i = 0; i < 20; i++) archive.preserveReceipts(prepareRows(expiredAt + i), 0);
    archive.preserveReceipts(prepareRows(liveAt), 0);
  });
  old.close();

  const store = open({ segmented: true, clock: () => now });
  const { writer } = store;
  const count = writer.prepare('SELECT count(*) AS n FROM store_obs_comparisons');
  const legacy = comparisonHistory(writer);
  const matches = at => [...legacy.matches(market, 'peer-0', at, 0)];
  assert.equal(matches(expiredAt + 19).length, 1);
  writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  store.maintainObservations(now);
  store.maintainObservations(now + 5000);
  assert.equal(count.get().n, 17);
  assert.equal(matches(expiredAt + 19).length, 0);
  assert.equal(matches(liveAt).length, 1);
  assert.ok(statSync(store.file + '-wal').size < 256 * 1024);
  for (let i = 2; i <= 5; i++) store.maintainObservations(now + i * 5000);
  assert.equal(count.get().n, 1);
});

test('startup skips an unfinished or corrupt bucket and replays report counts after an interrupted flush', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 1000 };
  let s = open(options);
  register(s);
  s.insertObservations([row(100)]);
  s.flushObservations();
  s.insertObservations([row(150)]);
  s.flushObservations();
  const evidenceDir = s.file + '.evidence';
  const newest = join(evidenceDir, readdirSync(evidenceDir).find(name => name.startsWith('2-')));
  const data = readFileSync(newest);
  data[data.length - 1] ^= 1;
  writeFileSync(newest, data);
  writeFileSync(join(evidenceDir, '999.gq.tmp'), Buffer.alloc(5));
  s.transaction(db => {
    db.exec('DELETE FROM store_report_activity; DELETE FROM store_reporters_seen; UPDATE store_obs_clock SET seq=0');
  });
  s.close();
  s = open(options);
  assert.equal(s.nearestObservation(market, 'self', 100, 0).price, '1');
  assert.equal(s.nearestObservation(market, 'self', 150, 0), undefined);
  assert.equal(s.reportsSince('self', 0), 1);
  assert.equal(s.insertObservations([row(175)], accepted => assert.equal(accepted.seq, 3)), 1);
  s.flushObservations();
  assert.equal(s.reader.prepare('SELECT sum(reports) AS n FROM store_report_activity').get().n, 2);
  assert.equal(readdirSync(evidenceDir).some(name => name.endsWith('.tmp')), false);
});

test('a durable comparison reservation cannot be reused after losing the in-flight raw receipt', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 1000 };
  let s = open(options);
  register(s);
  s.transaction(() => s.evidence.reserveSequence(42));
  s.close();
  s = open(options);
  assert.equal(s.reportsSince('self', 0), 0);
  assert.equal(s.insertObservations([row(100)], receipt => assert.equal(receipt.seq, 43)), 1);
  assert.equal(s.reportsSince('self', 0), 1);
});

test('pair resets cover evicted and late receipts and survive rollback and restart', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 1000, maxLatestPairs: 1 };
  const other = 'cex:test:TWO-USD';
  let s = open(options);
  register(s);
  register(s, other);
  s.insertObservations([row(100), row(200, '2', { market: other })]);
  s.close();

  s = open(options);
  const latest = () => [...s.evidence.latestQuotes()].filter(r => r.market === market).map(r => r.srcTs);
  const clear = () => s.transaction(() => s.evidence.clearLatest(market));
  assert.deepEqual(latest(), [100]);
  assert.throws(() => s.transaction(() => { clear(); throw new Error('aborted'); }), /aborted/);
  assert.deepEqual(latest(), [100]);
  clear();
  assert.equal(s.insertObservations([row(90)]), 1);
  assert.deepEqual(latest(), [90]);
  clear();
  assert.deepEqual(latest(), []);
  s.close();

  s = open(options);
  assert.deepEqual(latest(), []);
  s.insertObservations([row(150)]);
  assert.deepEqual(latest(), [150]);
});

test('one minute of fixed receipt batches stays below 3 MiB of segment and logical WAL writes', t => {
  const open = storeOpener(t);
  let now = 1_000_000;
  const s = open({ segmented: true, clock: () => now });
  const markets = Array.from({ length: 440 }, (_, i) => 'cex:test:COIN' + i + '-USD');
  s.transaction(() => { for (const id of markets) register(s, id); });
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  for (let sec = 0; sec < 60; sec++) {
    now += 1000;
    const rows = markets.map((market, i) => row(now - i, '1.' + ((i + sec) % 100), {
      market, reporter: String(i % 8).repeat(64), baseVol24h: '203331', quoteVol24hUsd: '243331',
    }));
    assert.equal(s.insertObservations(rows), rows.length);
    if (sec % 5 === 4) s.flushObservations();
  }
  const written = statSync(s.file + '-wal').size + s.observationFileBytes();
  assert.ok(written < 3 * 1024 ** 2, 'fixed replay appended ' + written + ' bytes in one minute');
  assert.equal(s.reader.prepare('SELECT count(*) AS n FROM obs').get().n, 0);
  assert.equal(s.reader.prepare('SELECT sum(reports) AS n FROM store_report_activity').get().n, 26_400);
});

test('staged candles retain exact values and history resets across restart', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 200_000 };
  const asset = 'gw:one';
  let s = open(options);
  s.upsertAsset({ id: asset, symbol: 'ONE', name: 'One' });
  const write = (at, price) => s.recordPrices([{ asset, at, price }]);
  const query = () => s.candles({ asset, tf: '1h' });
  // Node 22.13 cannot open the read-only URI; the reader then opens the file normally.
  if (!s.reader.mainWritable) assert.throws(() => s.reader.exec('CREATE TABLE main.unexpected (n INTEGER)'), /readonly/);
  write(60_000, '1');
  write(120_000, '2');
  write(60_001, '2.00');
  s.flushObservations();
  const [bar] = query();
  assert.deepEqual([bar.open, bar.high, bar.low, bar.close, bar.samples], ['1', '2', '1', '2', 3]);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 0);
  s.close();
  s = open(options);
  assert.deepEqual(query(), [bar]);
  s.clearCandles(asset);
  s.close();
  s = open(options);
  assert.deepEqual(query(), []);
  write(60_000, '3');
  s.flushCandleProjection();
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 4);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_candle_batches').get().n, 0);
  assert.equal(query()[0].close, '3');
});

test('active candles stay in the compressed journal during scheduled compaction', t => {
  const open = storeOpener(t), now = 200_000, options = { segmented: true, clock: () => now };
  let s = open(options);
  const assets = Array.from({ length: 512 }, (_, i) => 'gw:active-' + i);
  s.transaction(() => {
    for (const id of assets) s.upsertAsset({ id, name: id, symbol: id });
  });
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  for (let i = 0; i < 60; i++) {
    s.recordPrices(assets.map(asset => ({ asset, at: now + i, price: String(i + 1) })));
    s.flushObservations();
  }
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 0);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_candle_batches WHERE id=1').get().n, 1);
  assert.ok(statSync(s.file + '-wal').size < 768 * 1024);
  const query = () => s.candles({ asset: assets[0], tf: '1m' })[0];
  assert.equal(query().samples, 60);
  s.close();
  s = open(options);
  assert.equal(query().samples, 60);
  assert.equal(query().close, '60');
});

test('Round 2 candle batches stay readable and can be folded with new batches', t => {
  const open = storeOpener(t), asset = 'gw:legacy-candle';
  let s = open();
  s.upsertAsset({ id: asset, name: 'Legacy', symbol: 'LEGACY' });
  s.writer.exec(`CREATE TABLE store_candle_batches (id INTEGER PRIMARY KEY,clearAsset TEXT,data BLOB,
    CHECK((clearAsset IS NULL) <> (data IS NULL))) STRICT`);
  const first = { asset, tf: '1m', ts: 60_000, open: '1', high: '1', low: '1', close: '1', samples: 1,
    firstTs: 61_000, firstId: 0, lastTs: 61_000, lastId: 0 };
  s.writer.prepare('INSERT INTO store_candle_batches(data) VALUES (?)').run(gzipSync(JSON.stringify([first])));
  s.close();
  s = open({ segmented: true });
  const quote = () => s.candles({ asset })[0];
  assert.equal(quote().samples, 1);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 0);
  s.recordPrices([{ asset, at: 61_001, price: '2' }]);
  s.flushCandleProjection();
  assert.deepEqual([quote().open, quote().close, quote().samples], ['1', '2', 2]);
  s.close();
  s = open({ segmented: true });
  assert.deepEqual([quote().open, quote().close, quote().samples], ['1', '2', 2]);
});

test('durable pending ranks sort the live list before the asset indexes are updated', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 200_000 };
  let s = open(options);
  const first = 'gw:one', second = 'gw:two';
  s.upsertAsset({ id: first, symbol: 'ONE', name: 'One', rank: 1 });
  s.upsertAsset({ id: second, symbol: 'TWO', name: 'Two', rank: 2 });
  s.transaction(() => { s.setAssetRank(first, 3); s.setAssetRank(second, 1); });
  const ranked = () => s.listMarkets({ include: 'hidden' }).map(({ id, rank }) => [id, rank]);
  assert.deepEqual(ranked(), [[second, 1], [first, 3]]);
  assert.equal(s.writer.prepare('SELECT rank FROM assets WHERE id=?').get(first).rank, 1);
  s.close();
  s = open(options);
  assert.deepEqual(ranked(), [[second, 1], [first, 3]]);
  s.flushAssetRanks();
  assert.equal(s.writer.prepare('SELECT rank FROM assets WHERE id=?').get(first).rank, 3);
});

test('rank compaction packs the current values and restores them without rewriting asset indexes', t => {
  const open = storeOpener(t);
  let s = open();
  const ids = Array.from({ length: 17_408 }, (_, i) => 'gw:rank' + i);
  s.transaction(() => {
    for (const id of ids) s.upsertAsset({ id, symbol: 'T', name: 'Token', rank: 1 });
  });
  s.close();
  s = open({ segmented: true });
  s.transaction(() => {
    for (const id of ids) s.setAssetRank(id, 2);
  });
  s.flushObservations();
  for (let rank = 3; rank <= 36; rank++) {
    s.setAssetRank(ids[0], rank);
    s.flushObservations();
  }
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  s.setAssetRank(ids[0], null);
  s.flushObservations();
  assert.ok(statSync(s.file + '-wal').size < 128 * 1024);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM assets WHERE rank=1').get().n, ids.length);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_rank_batches').get().n, 1);
  s.close();

  s = open({ segmented: true });
  assert.equal(s.getAsset(ids[0]).rank, null);
  assert.equal(s.getAsset(ids[1]).rank, 2);
  s.flushAssetRanks();
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM assets WHERE rank=2').get().n, ids.length - 1);
});

test('hourly imports are durable and an in-flight local candle wins over a venue import', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 10_000_000 };
  let s = open(options);
  const asset = 'gw:one', hour = 3_600_000;
  s.upsertAsset({ id: asset, symbol: 'ONE', name: 'One' });
  s.recordPrices([{ asset, at: hour + 1000, price: '7' }]);
  const venue = { source: 'spot', open: '1', high: '5', low: '1', close: '4' };
  assert.equal(s.importHourlyCandles(asset, [{ ...venue, ts: 0 }, { ...venue, ts: hour }]), 1);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_candle_batches').get().n, 1);
  assert.deepEqual(s.candles({ asset, tf: '1h' }).map(bar => bar.close), ['4', '7']);
  s.close();
  s = open(options);
  assert.deepEqual(s.candles({ asset, tf: '1h' }).map(bar => bar.close), ['4', '7']);
});

test('packed venue candle history merges late samples and expires partial packs exactly', t => {
  const open = storeOpener(t), options = { segmented: true };
  const asset = 'gw:packed-hours', hour = 3_600_000, start = 1000 * hour;
  let s = open(options);
  s.upsertAsset({ id: asset, symbol: 'PACK', name: 'Packed' });
  const input = Array.from({ length: 96 }, (_, i) => ({
    ts: start + i * hour, open: '4', high: '6', low: '2', close: String(i + 3), source: 'fixture',
  }));
  assert.equal(s.importHourlyCandles(asset, input), input.length);
  s.flushCandleProjection();
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 0);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_candle_packs').get().n, 2);
  assert.equal(s.importHourlyCandles(asset, input), 0);
  assert.equal(s.candles({ asset, tf: '1h', limit: 3, offset: 5 })[0].close, '8');

  const ts = start + 12 * hour;
  const get = () => s.candles({ asset, tf: '1h', from: ts, to: ts + hour })[0];
  s.recordPrices([{ asset, price: '99', at: ts + 5 }]);
  const merged = get();
  assert.deepEqual([merged.open, merged.high, merged.low, merged.close, merged.samples], ['4', '99', '2', '15', 2]);
  s.flushCandleProjection();
  assert.deepEqual(get(), merged);
  s.close();
  s = open(options);
  assert.deepEqual(get(), merged);
  s.prune({ sync: true, now: start + (90 * 24 + 35) * hour });
  const visible = s.candles({ asset, tf: '1h' });
  assert.equal(visible.length, 61);
  assert.equal(visible[0].ts, start + 35 * hour);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_candle_packs').get().n, 2);
  assert.equal(s.clearCandles(asset), 62, 'the daily bar also survives the age prune');
  assert.deepEqual(s.candles({ asset, tf: '1h' }), []);
});

test('venue candle compaction writes packed chunks for thousands of historical hours', t => {
  const s = storeOpener(t)({ segmented: true });
  const bars = Array.from({ length: 96 }, (_, i) => ({
    ts: (1000 + i) * 3_600_000, open: String(i + 3), high: String(i + 4),
    low: String(i + 2), close: String(i + 3), source: 'fixture',
  }));
  s.transaction(() => {
    for (let i = 0; i < 128; i++) {
      const id = 'gw:pack-' + i;
      s.upsertAsset({ id, symbol: id, name: id });
      assert.equal(s.importHourlyCandles(id, bars), bars.length);
    }
  });
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  s.flushCandleProjection();
  const written = statSync(s.file + '-wal').size;
  assert.ok(written < 300 * 1024, 'compacting 12,288 imported hours wrote ' + written + ' bytes');
  assert.equal(s.reader.prepare('SELECT count(*) AS n FROM candles').get().n, 12_288);
});

test('bulk venue history shares source commits and skips the import journal', async t => {
  const open = storeOpener(t), legacy = open();
  const assets = Array.from({ length: 32 }, (_, i) => 'gw:venue-' + i);
  legacy.transaction(() => {
    for (const id of assets.slice(1)) legacy.upsertAsset({ id, name: id, symbol: id });
  });
  legacy.close();
  const s = open({ segmented: true });
  t.after(() => s.close());
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  const bars = Array.from({ length: 96 }, (_, i) => ({
    ts: i * 3_600_000, open: '3.13', high: '6.33', low: '2.78', close: String(3 + i / 1000), source: 'fixture',
  }));
  const [missing, ...imports] = await Promise.allSettled(assets.map(id => s.batchImportHourlyCandles(id, bars)));
  assert.equal(missing.status, 'rejected');
  assert.match(missing.reason.message, /FOREIGN KEY/);
  assert.deepEqual(imports.map(result => result.value), Array(31).fill(96));
  assert.equal(s.reader.prepare('SELECT count(*) AS n FROM candles').get().n, 31 * 96);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_candle_batches').get().n, 0);
  assert.ok(statSync(s.file + '-wal').size < 256 * 1024);
});

test('market activity and same-time visibility updates remain visible through the durable batch', t => {
  const open = storeOpener(t), now = 10_000, options = { segmented: true, clock: () => now };
  let s = open(options);
  const asset = 'gw:one';
  s.upsertAsset({ id: asset, symbol: 'ONE', name: 'One' });
  s.trackMarketActivity(() => now, s.onPrune);
  s.upsertPrice({ asset, price: '7', at: now - 1000, visibility: 'unconfirmed' });
  s.recordMarketActivity(asset, now);
  s.upsertPrice({ asset, price: '7', at: now - 1000, visibility: 'live' });
  assert.equal(s.getAsset(asset).visibility, 'live');
  assert.equal(s.writer.prepare('SELECT visibility FROM store_market_list WHERE asset=?').get(asset).visibility, 'unconfirmed');
  s.close();
  s = open(options);
  s.trackMarketActivity(() => now, s.onPrune);
  assert.equal(s.getAsset(asset).visibility, 'live');
  s.flushMarketProjection();
  assert.equal(s.writer.prepare('SELECT lastObserved FROM store_market_list WHERE asset=?').get(asset).lastObserved, now);
});
