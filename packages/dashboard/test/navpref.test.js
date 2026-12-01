// Manual nav collapse/expand: stored as 'gator-nav' = 'min' | 'full'; without a choice the width decides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAV_KEY, readNavPref, saveNavPref, navMode, flipNav, navToggleAttrs } from '../public/js/lib/navpref.js';

const store = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};

test('the width decides until the owner chooses', () => {
  assert.equal(navMode(null, false), 'full');
  assert.equal(navMode(null, true), 'rail');
  assert.equal(navMode('min', false), 'rail');
  assert.equal(navMode('full', true), 'full');
});

test('collapse and expand are remembered at any width', () => {
  const s = store();
  assert.equal(readNavPref(s), null);
  saveNavPref(s, flipNav(navMode(readNavPref(s), false)));
  assert.equal(s.m.get(NAV_KEY), 'min');
  // Narrow window (embedded): the rail by default, and the owner can expand it.
  saveNavPref(s, flipNav(navMode(readNavPref(s), true)));
  assert.equal(s.m.get(NAV_KEY), 'full');
  assert.equal(navMode(readNavPref(s), true), 'full');
  saveNavPref(s, null);
  assert.equal(s.m.has(NAV_KEY), false);
  s.m.set(NAV_KEY, 'junk');
  assert.equal(readNavPref(s), null);
});

test('blocked or missing storage falls back to the width rule', () => {
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(readNavPref(blocked), null);
  assert.doesNotThrow(() => saveNavPref(blocked, 'min'));
  assert.equal(readNavPref(undefined), null);
  assert.doesNotThrow(() => saveNavPref(undefined, 'full'));
});

test('toggle button says what it will do', () => {
  assert.deepEqual(navToggleAttrs(false), { expanded: 'true', label: 'Collapse sidebar to icons', title: 'Collapse sidebar' });
  assert.deepEqual(navToggleAttrs(true), { expanded: 'false', label: 'Expand sidebar', title: 'Expand sidebar' });
});
