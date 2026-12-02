import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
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

test('price checkpoints can recover before old frames are retired', t => {
  const now = performance.now.bind(performance);
  let advance = 0;
  t.mock.method(performance, 'now', () => now() + advance);
  const open = storeOpener(t), options = { segmented: true, clock: () => NOW };
  const store = open(options), ids = assets(store, 1600), [first, second] = ids;
  const put = (asset, price) => store.upsertPrice({ asset, at: NOW, price, visibility: 'live' });
  store.transaction(() => { for (const id of ids) put(id, '7'); });
  store.flushObservations();
  put(first, '8');
  store.removePrice(second);
  advance = 300_001;
  const steps = store.deferred.flushSteps();
  const saved = store.writer.prepare('SELECT count(*) AS n FROM store_price_cursors');
  while (!saved.get().n) assert.equal(steps.next().done, false);
  put(first, '9'); // A post-checkpoint write must stay out of the checkpoint snapshot.
  const reopened = open(options);
  assert.equal(reopened.getPrice(first).price, '8');
  assert.equal(reopened.getPrice(second), undefined);
  assert.equal(reopened.reader.prepare('SELECT count(*) AS n FROM prices').get().n, ids.length - 1);
  reopened.close();
  finishSteps(steps);
  finishSteps(store.deferred.flushSteps());
  store.close();
  const final = open(options);
  assert.equal(final.getPrice(first).price, '9');
  assert.equal(final.getPrice(second), undefined);
});

test('partially folded candle checkpoints preserve samples, late writes and resets', t => {
  const open = storeOpener(t), options = { segmented: true, clock: () => NOW };
  let store = open(options), ids = assets(store, 1200), [first, second] = ids;
  const secondPeriod = NOW + 180_000;
  store.recordPrices(ids.map(asset => ({ asset, price: '1', at: NOW })));
  store.recordPrices(ids.map(asset => ({ asset, price: '2', at: secondPeriod })));
  store.close();
  // Old-format rows force the journal rewrite without writing millions of samples.
  const legacy = open();
  const append = legacy.writer.prepare('INSERT INTO store_candle_batches(data) VALUES (?)');
  const empty = gzipSync('[]');
  legacy.transaction(() => { for (let i = 0; i < 512; i++) append.run(empty); });
  legacy.close();
  store = open(options);
  const read = (from, asset) => Object.fromEntries(['1m', '5m', '1h', '1d']
    .map(tf => [tf, from.candles({ asset, tf })]));
  const before = read(store, first), last = read(store, ids.at(-1));
  const steps = store.relieveCandleSteps();
  const folded = store.writer.prepare('SELECT count(*) AS n FROM store_candle_folded');
  while (!folded.get().n) assert.equal(steps.next().done, false);
  assert.deepEqual(read(store, first), before);
  assert.deepEqual(read(store, ids.at(-1)), last);
  const reopened = open(options);
  assert.deepEqual(read(reopened, first), before);
  assert.deepEqual(read(reopened, ids.at(-1)), last);
  reopened.close();
  store.recordPrices([{ asset: first, price: '4', at: NOW + 1 }]);
  store.clearCandles(second);
  store.recordPrices([{ asset: second, price: '6', at: secondPeriod }]);
  finishSteps(steps);
  const expected = [read(store, first), read(store, second), read(store, ids.at(-1))];
  assert.deepEqual(expected[0]['1m'].map(row => [row.close, row.samples]), [['4', 2], ['2', 1]]);
  assert.deepEqual(expected[1]['1h'].map(row => [row.close, row.samples]), [['6', 1]]);
  store.close();
  const final = open(options);
  assert.deepEqual([read(final, first), read(final, second), read(final, ids.at(-1))], expected);
});
