import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RowHeights } from './row-heights.js';
import { rowWindow, timelineSlots, windowCovers } from './virtual-window.js';

const keysUpTo = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => `row-${from + index}`);
const heightsOf = (count: number, kind: (index: number) => string = () => 'text') => {
  const heights = new RowHeights();
  heights.setRows(
    keysUpTo(count),
    Array.from({ length: count }, (_, index) => kind(index)),
  );
  return heights;
};
/** Heights that repeat without a pattern the tree could hide behind. */
const heightAt = (index: number) => 20 + ((index * 7919) % 311);

test('offsets and lookups agree with a plain sum, for counts around powers of two', () => {
  for (const count of [1, 2, 3, 7, 8, 9, 100, 1000]) {
    const heights = heightsOf(count);
    const plain = keysUpTo(count).map((_key, index) => heightAt(index));
    plain.forEach((height, index) => heights.measure(`row-${index}`, height));
    let top = 0;
    plain.forEach((height, index) => {
      assert.equal(heights.offset(index), top);
      assert.equal(heights.indexAt(top), index);
      assert.equal(heights.indexAt(top + height - 1), index);
      top += height;
    });
    assert.equal(heights.total, top);
    assert.equal(heights.indexAt(-5), 0);
    assert.equal(heights.indexAt(top + 5), count - 1);
  }
});

test('an unmeasured row takes its own kind’s average, and measured rows survive a prepend', () => {
  const heights = heightsOf(4, (index) => (index % 2 ? 'tool' : 'text'));
  heights.measure('row-0', 100);
  heights.measure('row-0', 200);
  heights.measure('row-1', 30);
  heights.measure('gone', 999);
  heights.setRows(
    ['early-text', 'early-tool', ...keysUpTo(4)],
    ['text', 'tool', 'text', 'tool', 'text', 'tool'],
  );
  assert.equal(heights.offset(1), 200);
  assert.equal(heights.offset(2), 230);
  assert.equal(heights.offset(heights.indexOf('row-1')!), 430);
  assert.equal(heights.total, 3 * 230);
});

test('ten thousand rows mount a small window anywhere, and it covers the viewport', () => {
  const heights = heightsOf(10_000);
  for (let index = 0; index < 10_000; index += 1) heights.measure(`row-${index}`, heightAt(index));
  for (const top of [0, 1, 50_000, 900_000, heights.total - 800, heights.total + 4_000]) {
    const { start, end } = rowWindow(heights, top, 800);
    assert.ok(end - start <= 60, `${end - start} rows at ${top}`);
    assert.ok(start === 0 || heights.offset(start) <= top);
    assert.ok(end === 10_000 || heights.offset(end) >= top + 800);
  }
  assert.deepEqual(rowWindow(new RowHeights(), 0, 800), { start: 0, end: 0 });
});

test('spaces and rows together keep the full height, with pinned rows left mounted', () => {
  const heights = heightsOf(50);
  for (let index = 0; index < 50; index += 1) heights.measure(`row-${index}`, heightAt(index));
  const slots = timelineSlots(heights, { start: 20, end: 23 }, [2, 21, 49, -1, 50]);
  assert.deepEqual(
    slots.map((slot) => (slot.kind === 'row' ? slot.index : 'space')),
    ['space', 2, 'space', 20, 21, 22, 'space', 49],
  );
  const height = slots.reduce(
    (total, slot) => total + (slot.kind === 'space' ? slot.height : heightAt(slot.index)),
    0,
  );
  assert.equal(height, heights.total);
  assert.equal(new Set(slots.map(({ key }) => key)).size, slots.length);
});

test('a window is kept until the viewport needs a row it lacks', () => {
  const mounted = { start: 10, end: 30 };
  assert.ok(windowCovers(mounted, { start: 10, end: 30 }));
  assert.ok(!windowCovers(mounted, { start: 9, end: 20 }));
  assert.ok(!windowCovers(mounted, { start: 20, end: 31 }));
});
