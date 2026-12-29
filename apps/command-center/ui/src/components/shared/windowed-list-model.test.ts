import assert from 'node:assert/strict';
import { test } from 'node:test';

import { windowIndexes, windowOffsets, windowRowAt } from './windowed-list-model.js';

const rows = Array.from({ length: 1000 }, (_, index) => ({
  key: `row-${index}`,
  ids: [`row-${index}`],
  estimate: 100,
}));

test('measured heights move the rows after them, estimates fill in for the rest', () => {
  const offsets = windowOffsets(rows, new Map([['row-1', 250]]));
  assert.deepEqual(offsets.slice(0, 4), [0, 100, 350, 450]);
  assert.equal(offsets[1000], 100_150);
  assert.equal(windowRowAt(offsets, 349), 1);
  assert.equal(windowRowAt(offsets, 350), 2);
});

test('only rows near the viewport show, plus the kept ones in list order', () => {
  const offsets = windowOffsets(rows, new Map());
  assert.deepEqual(windowIndexes(offsets, 5000, 5250), [50, 51, 52]);
  assert.deepEqual(windowIndexes(offsets, 5000, 5250, [900, 51, 3, -1]), [3, 50, 51, 52, 900]);
  assert.deepEqual(windowIndexes(offsets, -600, 150), [0, 1]);
  assert.deepEqual(windowIndexes(offsets, 99_950, 101_000), [999]);
  assert.deepEqual(windowIndexes([0], 0, 100), []);
});
