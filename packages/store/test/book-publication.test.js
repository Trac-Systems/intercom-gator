import assert from 'node:assert/strict';
import test from 'node:test';
import { finishSteps } from '../src/work-slices.js';
import { storeOpener } from './fixture.js';

const NOW = 3_600_000;

function assets(store, count) {
  const ids = Array.from({ length: count }, (_, i) => 'fixture:' + String(i).padStart(6, '0'));
  store.transaction(() => {
    for (const id of ids) store.upsertAsset({ id, name: id, symbol: id });
  });
  return ids;
}

test('the staged book is private until publication and an interleaved edit wins', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => NOW };
  const store = open(options), [a, b, c] = assets(store, 3);
  for (const asset of [a, b]) store.upsertPrice({ asset, at: NOW, price: '1', visibility: 'live', marketCap: 10 });
  store.setAssetRank(a, 2);
  const book = store.stageBook();
  book.price(a, { asset: a, at: NOW + 1, price: '2', marketCap: 20, visibility: 'live' });
  book.price(b, null);
  book.price(c, { asset: c, at: NOW + 1, price: '3', visibility: 'live' });
  book.rank(a, 1);
  book.rank(c, 2);
  const read = () => store.listMarkets({ now: NOW + 1 }).map(row => [row.id, row.price, row.rank]);
  assert.deepEqual(read(), [[a, '1', 2], [b, '1', null]]);
  book.publish();
  assert.deepEqual(read(), [[a, '2', 1], [c, '3', 2]]);
  assert.equal(store.marketCounts({ now: NOW + 1 }).total, 2);
  assert.throws(() => store.transaction(() => {
    store.clearPriceMarketCap(a);
    store.setAssetRank(a, 3);
    throw new Error('abort');
  }), /abort/);
  assert.deepEqual(read(), [[a, '2', 1], [c, '3', 2]]);
  store.clearPriceMarketCap(a);
  store.setAssetRank(a, 3);
  finishSteps(book.finish());
  assert.equal(store.getPrice(a).marketCap, null);
  assert.equal(store.getPrice(b), undefined);
  assert.deepEqual(read(), [[c, '3', 2], [a, '2', 3]]);
  store.close();
  assert.equal(open(options).getAsset(a).rank, 3);
});
