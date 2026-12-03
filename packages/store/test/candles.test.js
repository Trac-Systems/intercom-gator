import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import test from 'node:test';
import { fixture, storeOpener } from './fixture.js';
import { PROJECTION_COMPACT_BATCHES } from '../src/deferred-writes.js';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function markets(s) {
  s.upsertAsset({ id: 'eth:native', symbol: 'ETH', name: 'Ethereum' });
  const market = 'cex:test:ETH-USD';
  s.upsertMarket({ id: market, base: 'ETH', quote: 'USD', kind: 'cex', exchange: 'test' });
  s.linkAssetMarket('eth:native', market);
}

const price = (at, value) => ({ asset: 'eth:native', price: value, at });
const obs = (srcTs, value, fields = {}) => ({ market: 'cex:test:ETH-USD', reporter: 'one', srcTs, price: value, ...fields });
const bars = (s, tf, opts = {}) => s.candles({ asset: 'eth:native', tf, ...opts }).map(r =>
  [r.ts, r.open, r.high, r.low, r.close, r.samples]);

test('late aggregate samples yield exact, chronological OHLC at every resolution', t => {
  const s = fixture(t);
  markets(s);
  const high = '21.000000000000000002', low = '21.000000000000000001';
  assert.equal(s.recordPrices([price(day + 1, '90'), price(hour, '50'), price(5 * minute, '40'), price(59_999, high)]), 4);
  assert.equal(s.recordPrices([price(1, low), price(minute, '020.0')]), 2);
  assert.deepEqual(bars(s, '1m', { from: 0, to: minute }), [[0, low, high, low, high, 2]]);
  assert.deepEqual(bars(s, '5m'), [
    [0, low, high, '020.0', '020.0', 3],
    [5 * minute, '40', '40', '40', '40', 1],
    [hour, '50', '50', '50', '50', 1],
    [day, '90', '90', '90', '90', 1],
  ]);
  assert.deepEqual(bars(s, '1h', { to: hour }), [[0, low, '40', '020.0', '40', 4]]);
  assert.deepEqual(bars(s, '1d'), [[0, low, '50', '020.0', '50', 5], [day, '90', '90', '90', '90', 1]]);
});

test('raw quotes never draw asset candles, however far off they are', t => {
  const s = fixture(t);
  markets(s);
  assert.equal(s.insertObservations([obs(1, '1800'), obs(2, '2690', { reporter: 'two' }), obs(3, '9', { priceUsd: '9' })]), 3);
  assert.deepEqual(bars(s, '1d'), []);
  assert.equal(s.observations({ market: 'cex:test:ETH-USD' }).length, 3);
  s.recordPrices([price(4, '1805')]);
  assert.deepEqual(bars(s, '1d'), [[0, '1805', '1805', '1805', '1805', 1]]);
});

test('batch error rolls back all raw rows and bars', t => {
  const s = fixture(t);
  markets(s);
  assert.throws(() => s.insertObservations([obs(1, '1'), obs(2, 'invalid')]), /decimal string/);
  assert.deepEqual(s.observations({ market: 'cex:test:ETH-USD' }), []);
  assert.throws(() => s.recordPrices([price(1, '1'), price(2, 'invalid')]), /decimal string/);
  assert.deepEqual(bars(s, '1d'), []);
  assert.throws(() => s.candles({ asset: 'eth:native', tf: '3d' }), /timeframe/);
});

test('a wide candle book keeps its open buckets in a bounded durable journal', t => {
  const open = storeOpener(t);
  let s = open({ segmented: true });
  s.writer.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<17000)
    INSERT INTO assets(id,chain,address,symbol,name)
    SELECT 'gw:'||x,'gw',x,'GW','Gate fixture' FROM n;
    PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE);`);
  const samples = Array.from({ length: 17000 }, (_, i) => ({ asset: 'gw:' + (i + 1), price: '2.5', at: day + i }));
  assert.equal(s.recordPrices(samples), samples.length);
  s.flushObservations();
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 0);
  assert.ok(statSync(s.file + '-wal').size < 1024 ** 2);
  s.close();
  s = open({ segmented: true });
  assert.equal(s.candles({ asset: 'gw:17000', tf: '1d' })[0].close, '2.5');
});

test('historical close picks the latest eligible bucket across packed and active candles', t => {
  const s = fixture(t, { segmented: true });
  markets(s);
  s.importHourlyCandles('eth:native', Array.from({ length: 16 }, (_, i) => ({
    ts: (i + 1) * hour, open: '2', high: '4', low: '2', close: '3', source: 'fixture',
  })));
  s.recordPrices([price(15 * hour + 30, '5'), price(17 * hour + 30, '7')]);
  const close = at => s.candleClose({ asset: 'eth:native', tf: '1h', at, from: 14 * hour, to: 18 * hour })?.close;
  assert.equal(close(15 * hour + 10), '2');
  assert.equal(close(16 * hour + 10), '2');
  assert.equal(close(17 * hour + 10), '3');
  assert.equal(close(17 * hour + 30), '7');
});

test('startup repairs isolated prices across saved, packed and journal candles', async t => {
  const open = storeOpener(t);
  const options = { segmented: true, clock: () => 20 * day };
  let s = open(options);
  markets(s);
  const insert = s.writer.prepare(`INSERT INTO candles VALUES ('eth:native',?,?,?,?,?,?,3,?,0,?,0)`);
  for (const [tf, width] of [['1m', minute], ['5m', 5 * minute], ['1h', hour], ['1d', day]]) {
    insert.run(tf, width, '59543', '59543', '59543', '59543', width, width);
    insert.run(tf, 2 * width, '59542', '59708', '5759.5', '5759.5', 2 * width, 2 * width + 1);
    insert.run(tf, 3 * width, '59719', '59719', '59698', '59698', 3 * width, 3 * width);
  }
  s.importHourlyCandles('eth:native', Array.from({ length: 300 }, (_, i) => ({
    ts: (i + 100) * hour, open: '59543', high: i === 250 ? '160000' : '59543', low: '59543', close: '59543', source: 'fixture',
  })));
  s.recordPrices([price(30 * hour, '59543'), price(31 * hour, '8500'), price(32 * hour, '59543')]);
  s.close();
  s = open(options);
  const before = bars(s, '1h');
  assert.equal(before.find(r => r[0] === 31 * hour)[4], '8500');
  const { changed } = await s.repairCandles();
  assert.ok(changed >= 6);
  for (const [tf, width] of [['1m', minute], ['5m', 5 * minute], ['1h', hour], ['1d', day]]) {
    assert.deepEqual(bars(s, tf).find(r => r[0] === 2 * width), [2 * width, '59542', '59708', '59542', '59698', 3]);
  }
  assert.deepEqual(bars(s, '1h', { from: 350 * hour, limit: 1 }), [[350 * hour, '59543', '59543', '59543', '59543', 1]]);
  assert.deepEqual(bars(s, '1h').find(r => r[0] === 31 * hour), [31 * hour, '59543', '59543', '59543', '59543', 1]);
  s.close();
  s = open(options);
  assert.equal((await s.repairCandles()).scanned, 0);
  assert.equal(bars(s, '1h').find(r => r[0] === 31 * hour)[4], '59543');
  s.clearCandles('eth:native');
  assert.deepEqual(bars(s, '1h'), []);
});

test('new closed candles are repaired and a late price can confirm the original move', async t => {
  let now = minute;
  const open = storeOpener(t);
  const options = { segmented: true, clock: () => now };
  let s = open(options);
  markets(s);
  await s.repairCandles();
  for (const value of ['59000', '59000', '4100']) {
    s.recordPrices([price(now, value)]);
    now += minute;
    await s.repairCandles();
  }
  s.recordPrices([price(now, '59000')]);
  assert.equal(bars(s, '1m').find(r => r[0] === 3 * minute)[4], '4100');
  s.close();
  now += minute;
  s = open(options);
  await s.repairCandles();
  assert.equal(bars(s, '1m').find(r => r[0] === 3 * minute)[4], '59000');
  s.recordPrices([price(4 * minute + 1, '4200')]);
  now += minute;
  s.recordPrices([price(now, '4100')]);
  await s.repairCandles();
  assert.equal(bars(s, '1m').find(r => r[0] === 3 * minute)[4], '4100');
  assert.equal(bars(s, '1m').find(r => r[0] === 4 * minute)[4], '4200');
});

test('scheduled candle compaction retires one sealed period while the other periods remain readable', t => {
  const open = storeOpener(t);
  let s = open({ segmented: true });
  s.writer.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1024)
    INSERT INTO assets(id,chain,address,symbol,name)
    SELECT 'gw:'||x,'gw',x,'GW','Gate fixture' FROM n;`);
  const assets = Array.from({ length: 1024 }, (_, i) => 'gw:' + (i + 1));
  for (const at of [2 * minute, 3 * minute, 4 * minute]) {
    s.recordPrices(assets.map(asset => ({ asset, price: '2.5', at })));
  }
  for (let i = 0; i < PROJECTION_COMPACT_BATCHES; i++) {
    s.recordPrices([{ asset: assets[0], price: '3', at: 10 * minute + i }]);
    s.flushObservations();
  }
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  s.recordPrices([{ asset: assets[0], price: '4', at: 10 * minute + PROJECTION_COMPACT_BATCHES }]);
  s.flushObservations();
  const { count, oldest, newest } = s.writer.prepare('SELECT count(*) AS count,min(ts) AS oldest,max(ts) AS newest FROM candles').get();
  assert.deepEqual([count, oldest, newest], [1024, 2 * minute, 2 * minute]);
  assert.ok(statSync(s.file + '-wal').size < 256 * 1024);
  s.close();
  s = open({ segmented: true });
  assert.deepEqual(s.candles({ asset: assets[0], tf: '1m' }).map(row => row.close), ['2.5', '2.5', '2.5', '4']);
});

test('repeated open candle updates compact into the journal without rewriting the candle table', t => {
  const open = storeOpener(t);
  let s = open({ segmented: true });
  markets(s);
  for (let i = 0; i < 160; i++) {
    s.recordPrices([price(day + i, String(i + 1))]);
    s.flushObservations();
  }
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM candles').get().n, 0);
  assert.ok(s.writer.prepare('SELECT count(*) AS n FROM store_candle_batches').get().n < 160);
  s.close();
  s = open({ segmented: true });
  assert.deepEqual(bars(s, '1d'), [[day, '1', '160', '1', '160', 160]]);
});
