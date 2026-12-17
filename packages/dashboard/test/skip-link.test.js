import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleSkipClick } from '../public/js/lib/skip.js';

const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function fakeEvent(closestLink) {
  const calls = { prevented: 0 };
  return {
    calls,
    event: {
      target: { closest: (selector) => (selector === 'a.skip' && closestLink ? closestLink : null) },
      preventDefault: () => { calls.prevented += 1; },
    },
  };
}

test('skip link stays in the shell: index.html has the link and a focusable main', () => {
  assert.match(indexHtml, /<a class="skip" href="#main">Skip to content<\/a>/);
  assert.match(indexHtml, /<main id="main" tabindex="-1">/);
});

test('skip link prevents the hash change and focuses main', () => {
  const focus = { count: 0 };
  let focused = false;
  const main = {
    focus() {
      focused = true;
      focus.count += 1;
      assert.equal(this.id, 'main');
    },
    id: 'main',
  };
  const { event, calls } = fakeEvent({ className: 'skip' });
  const doc = { getElementById: (id) => (id === 'main' ? main : null) };
  assert.equal(handleSkipClick(event, doc), true);
  assert.equal(calls.prevented, 1);
  assert.equal(focused, true);
  assert.equal(focus.count, 1);
});

test('other clicks are left to the normal shell handler', () => {
  const { event, calls } = fakeEvent(null);
  const doc = { getElementById: () => { throw new Error('main must not be read for other clicks'); } };
  assert.equal(handleSkipClick(event, doc), false);
  assert.equal(calls.prevented, 0);
});
