import assert from 'node:assert/strict';
import test from 'node:test';

import {
  findBarKeyAction,
  matchCountLabel,
  MAX_FIND_MATCHES,
  stepMatch,
  textMatchOffsets,
} from './page-find-overlay-model.js';

test('matches ignore case, never overlap, and take the query literally', () => {
  assert.deepEqual(textMatchOffsets('Run run RUN', 'run'), [0, 4, 8]);
  assert.deepEqual(textMatchOffsets('aaaa', 'aa'), [0, 2]);
  assert.deepEqual(textMatchOffsets('a.b axb (x)', '.b'), [1]);
  assert.deepEqual(textMatchOffsets('cost $5 (x)', '(x)'), [8]);
  assert.deepEqual(textMatchOffsets('anything', ''), []);
});

test('stepping wraps both ways and starts at either end', () => {
  assert.equal(stepMatch(-1, 3, 1), 0);
  assert.equal(stepMatch(-1, 3, -1), 2);
  assert.equal(stepMatch(2, 3, 1), 0);
  assert.equal(stepMatch(0, 3, -1), 2);
  assert.equal(stepMatch(1, 3, 1), 2);
  assert.equal(stepMatch(0, 0, 1), -1);
});

test('the count reads N / M, 0 matches, or nothing before a query', () => {
  assert.equal(matchCountLabel('', -1, 0), '');
  assert.equal(matchCountLabel('x', -1, 0), '0 matches');
  assert.equal(matchCountLabel('x', 1, 4), '2 / 4');
  assert.equal(matchCountLabel('x', 0, MAX_FIND_MATCHES), `1 / ${MAX_FIND_MATCHES}+`);
});

test('Enter steps forward, Shift+Enter back, Esc closes; modified keys are the page’s', () => {
  assert.equal(findBarKeyAction({ key: 'Enter' }), 'next');
  assert.equal(findBarKeyAction({ key: 'Enter', shiftKey: true }), 'previous');
  assert.equal(findBarKeyAction({ key: 'Escape' }), 'close');
  assert.equal(findBarKeyAction({ key: 'Escape', shiftKey: true }), null);
  assert.equal(findBarKeyAction({ key: 'Enter', isComposing: true }), null);
  assert.equal(findBarKeyAction({ key: 'g', metaKey: true }), null);
  assert.equal(findBarKeyAction({ key: 'a' }), null);
});
