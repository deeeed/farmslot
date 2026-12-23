import assert from 'node:assert/strict';
import { test } from 'node:test';

import { nextShareForKey, shareFromPointer } from './workbench-divider.js';

test('arrows move the divider the way they point', () => {
  // The workbench is right of the side divider, and above the other two.
  assert.equal(nextShareForKey('side', 0.5, 'ArrowLeft'), 0.55);
  assert.equal(nextShareForKey('side', 0.5, 'ArrowRight'), 0.45);
  for (const kind of ['top', 'split'] as const) {
    assert.equal(nextShareForKey(kind, 0.5, 'ArrowDown'), 0.55);
    assert.equal(nextShareForKey(kind, 0.5, 'ArrowUp'), 0.45);
    assert.equal(nextShareForKey(kind, 0.5, 'ArrowLeft'), null);
  }
  assert.equal(nextShareForKey('side', 0.8, 'ArrowLeft'), 0.8);
  assert.deepEqual(
    ['Home', 'End', 'Enter', 'a'].map((key) => nextShareForKey('side', 0.4, key)),
    [0.2, 0.8, 0.5, null],
  );
});

test('the divider follows the pointer within its limits', () => {
  const area = { left: 100, top: 50, width: 1000, height: 400 };
  const at = (clientX: number, clientY: number) => ({ clientX, clientY });
  assert.equal(shareFromPointer('side', at(700, 0), area), 0.4);
  assert.equal(shareFromPointer('top', at(0, 150), area), 0.25);
  assert.equal(shareFromPointer('split', at(0, 5000), area), 0.8);
  assert.equal(shareFromPointer('side', at(5000, 0), area), 0.2);
  assert.equal(shareFromPointer('side', at(0, 0), { ...area, width: 0 }), 0.5);
});
