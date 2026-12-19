import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import test from 'node:test';
import { storeOpener } from './fixture.js';

test('retiring legacy price indexes keeps rows and releases pages with bounded WAL writes', t => {
  const open = storeOpener(t), legacy = open();
  legacy.writer.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<16000)
    INSERT INTO assets(id,chain,address,symbol,name)
    SELECT 'gw:'||printf('%080x',x),'gw',printf('%080x',x),'GW','Gate fixture' FROM n;
    INSERT INTO prices(asset,price,at,change24h,volume24h,marketCap,trending)
    SELECT id,'2',234,0.2,200,100,3 FROM assets;`);
  const hasIndex = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='prices_price'").get();
  assert.ok(hasIndex(legacy.writer));
  legacy.close();

  const store = open({ segmented: true });
  assert.equal(hasIndex(store.writer), undefined);
  assert.equal(store.writer.prepare('SELECT count(*) AS n FROM prices').get().n, 16000);
  assert.equal(store.getPrice('gw:' + '1'.padStart(80, '0')).price, '2');
  assert.ok(statSync(store.file + '-wal').size < 1024 * 1024);
});

test('price frames coalesce rows without delaying readers or losing corrections on restart', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => 1_000_000 };
  let s = open(options);
  const assets = Array.from({ length: 512 }, (_, i) => 'gw:price-' + i);
  s.transaction(() => {
    for (const id of assets) s.upsertAsset({ id, name: id, symbol: id });
  });
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < 5; j++) s.transaction(() => {
      for (const asset of assets) s.upsertPrice({ asset, at: 1000 + i * 5 + j, price: String(i + 1) });
    });
    s.flushObservations();
  }
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM prices').get().n, 0);
  assert.ok(statSync(s.file + '-wal').size < 512 * 1024);
  const [asset, retired] = assets;
  assert.equal(s.getPrice(asset).price, '12');
  assert.equal(s.getAsset(asset).priceReal, 12);
  assert.equal(s.upsertPrice({ asset, at: 100, price: '3' }), 0);
  assert.throws(() => s.transaction(() => {
    s.upsertPrice({ asset, at: 100, price: '3' }, { replace: true });
    s.removePrice(retired);
    throw Error('aborted');
  }), /aborted/);
  assert.equal(s.getPrice(asset).price, '12');
  assert.equal(s.getPrice(retired).price, '12');
  s.upsertPrice({ asset, at: 100, price: '3', marketCap: 9 }, { replace: true });
  s.clearPriceMarketCap(asset);
  s.removePrice(retired);
  s.close();
  s = open(options);
  assert.deepEqual([s.getPrice(asset).at, s.getPrice(asset).price, s.getPrice(asset).marketCap], [100, '3', null]);
  assert.equal(s.getPrice(retired), undefined);
  s.flushPriceProjection();
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM prices').get().n, 0);
  assert.equal(s.reader.prepare('SELECT count(*) AS n FROM prices').get().n, assets.length - 1);
  assert.equal(s.writer.prepare('SELECT count(*) AS n FROM store_price_batches').get().n, 0);
  s.close();
  s = open(options);
  assert.equal(s.getPrice(asset).price, '3');
  assert.equal(s.getPrice(retired), undefined);
});

test('projected writes compare SQLite-coerced numbers and classify only the current timestamp', t => {
  const store = storeOpener(t)({ segmented: true, clock: () => 1000 });
  store.trackMarketActivity(() => 1000, store.onPrune);
  const asset = 'gw:price';
  store.upsertAsset({ id: asset, name: asset, symbol: 'GW' });
  const row = { asset, at: 1000, price: '1.23', change24h: 2.5, agents: 3, visibility: 'live' };
  assert.equal(store.upsertPrice(row), 1);
  assert.equal(store.upsertPrice({ ...row, change24h: '2.5', agents: '3' }), 0);
  assert.equal(store.upsertPrice({ ...row, at: 999, visibility: 'dust' }), 0);
  assert.equal(store.getAsset(asset).visibility, 'live');
  assert.equal(store.upsertPrice({ ...row, visibility: 'dust' }), 1);
  assert.equal(store.getAsset(asset).visibility, 'dust');
  assert.throws(() => store.upsertPrice({ ...row, asset: 'gw:unregistered' }), /FOREIGN KEY/);
  const stop = store.watchPriceChanges(() => {
    stop();
    store.upsertPrice({ ...row, at: 1002, visibility: 'dust' });
  });
  store.upsertPrice({ ...row, at: 1001 });
  assert.deepEqual([store.getPrice(asset).at, store.getAsset(asset).visibility], [1002, 'dust']);
});

test('a wide price book checkpoints packed snapshots without rewriting legacy price rows', t => {
  const open = storeOpener(t);
  let s = open();
  s.writer.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<36000)
    INSERT INTO assets(id,chain,address,symbol,name)
    SELECT 'gw:'||printf('%08x',x),'gw',printf('%08x',x),'GW','Gate fixture' FROM n;
    INSERT INTO prices(asset,price,at) SELECT id,'1',100 FROM assets;`);
  s.close();

  s = open({ segmented: true });
  const assets = s.writer.prepare('SELECT id FROM assets ORDER BY id').all().map(({ id }) => id);
  const [asset, retired] = assets;
  s.writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  for (let round = 0; round < 2; round++) {
    s.transaction(() => {
      for (const [i, id] of assets.entries()) {
        s.upsertPrice({ asset: id, price: '2.34', at: 101 + round, change24h: (i + round) / 37, volume24h: i * 17 });
      }
    });
    s.flushObservations();
  }
  s.removePrice(retired);
  s.flushPriceProjection();
  assert.ok(statSync(s.file + '-wal').size < 5 * 1024 ** 2);
  const { oldest, newest } = s.writer.prepare('SELECT min(at) AS oldest,max(at) AS newest FROM prices').get();
  assert.deepEqual([oldest, newest], [100, 100]);
  s.upsertPrice({ asset: retired, price: '3', at: 103 });
  s.clearPriceMarketCap(asset);
  s.close();

  s = open({ segmented: true });
  assert.equal(s.getPrice(asset).change24h, 1 / 37);
  assert.equal(s.getPrice(retired).price, '3');
  s.removePrice(retired);
  s.flushPriceProjection();
  s.close();
  s = open({ segmented: true });
  assert.equal(s.getPrice(retired), undefined);
  assert.equal(s.reader.prepare('SELECT count(*) AS n FROM prices').get().n, 35999);
});


test('bulk pack replay preserves decimal text, non-finite REAL fields, and legacy masks', t => {
  const open = storeOpener(t), legacy = open();
  const asset = 'gw:scale', removed = 'gw:removed';
  for (const id of [asset, removed]) {
    legacy.upsertAsset({ id, name: id, symbol: 'GW' });
    legacy.upsertPrice({ asset: id, price: '1', at: 100 });
  }
  legacy.close();
  let store = open({ segmented: true });
  const price = '0.000000000000000001234567890123456789';
  const marketCap = 4.4753157826760915e+157;
  store.upsertPrice({ asset, at: 101, price, change24h: 1 / 37, marketCap, volume24h: Infinity, trending: -Infinity });
  store.removePrice(removed);
  const expected = store.getPrice(asset);
  store.flushPriceProjection();
  store.close();

  store = open({ segmented: true });
  assert.deepEqual(store.getPrice(asset), expected);
  assert.equal(store.getPrice(asset).price, price);
  assert.equal(store.getPrice(asset).marketCap, marketCap);
  assert.equal(store.getPrice(asset).volume24h, Infinity);
  assert.equal(store.getPrice(asset).trending, -Infinity);
  assert.equal(store.getPrice(removed), undefined);
});
