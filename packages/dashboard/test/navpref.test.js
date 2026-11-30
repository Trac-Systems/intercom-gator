// Manual nav collapse: stored as 'gator-nav' = 'min', removed when expanded; storage errors never throw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAV_KEY, navCollapsed, saveNavCollapsed, navToggleAttrs } from '../public/js/lib/navpref.js';

const store = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};

test('collapse is remembered and cleared', () => {
  const s = store();
  assert.equal(navCollapsed(s), false);
  saveNavCollapsed(s, true);
  assert.equal(s.m.get(NAV_KEY), 'min');
  assert.equal(navCollapsed(s), true);
  saveNavCollapsed(s, false);
  assert.equal(s.m.has(NAV_KEY), false);
  assert.equal(navCollapsed(s), false);
});

test('blocked or missing storage falls back to expanded', () => {
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(navCollapsed(blocked), false);
  assert.doesNotThrow(() => saveNavCollapsed(blocked, true));
  assert.equal(navCollapsed(undefined), false);
  assert.doesNotThrow(() => saveNavCollapsed(undefined, true));
});

test('toggle button says what it will do', () => {
  assert.deepEqual(navToggleAttrs(false), { expanded: 'true', label: 'Collapse sidebar to icons', title: 'Collapse sidebar' });
  assert.deepEqual(navToggleAttrs(true), { expanded: 'false', label: 'Expand sidebar', title: 'Expand sidebar' });
});
