import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampRailWidth,
  DEFAULT_RAIL_PREFS,
  dragRailWidth,
  parseRailPrefs,
  RAIL_DEFAULT_WIDTH,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  railMaxWidth,
  railStacked,
  railWidthForKey,
  serializeRailPrefs,
} from './rail-layout.js';

test('rail width clamps to its bounds and always leaves the stage room', () => {
  assert.equal(clampRailWidth(100, 1400), RAIL_MIN_WIDTH);
  assert.equal(clampRailWidth(9000, 1400), RAIL_MAX_WIDTH);
  assert.equal(clampRailWidth(400.6, 1400), 401);
  // On a 700px viewport the stage keeps 360px, so the rail caps at 340px.
  assert.equal(railMaxWidth(700), 340);
  assert.equal(clampRailWidth(500, 700), 340);
  // A viewport too small for both never pushes the cap below the minimum.
  assert.equal(railMaxWidth(300), RAIL_MIN_WIDTH);
  assert.equal(clampRailWidth(Number.NaN, 1400), RAIL_DEFAULT_WIDTH);
});

test('dragging moves the rail by the pointer delta, clamped', () => {
  assert.equal(dragRailWidth(336, 64, 1400), 400);
  assert.equal(dragRailWidth(336, -64, 1400), 272);
  assert.equal(dragRailWidth(336, -500, 1400), RAIL_MIN_WIDTH);
  assert.equal(dragRailWidth(336, 900, 1400), RAIL_MAX_WIDTH);
});

test('splitter keys step, jump to bounds, and reset', () => {
  assert.equal(railWidthForKey('ArrowRight', 336, 1400), 352);
  assert.equal(railWidthForKey('ArrowLeft', 336, 1400, true), 272);
  assert.equal(railWidthForKey('Home', 336, 1400), RAIL_MIN_WIDTH);
  assert.equal(railWidthForKey('End', 336, 800), 440);
  assert.equal(railWidthForKey('Enter', 500, 1400), RAIL_DEFAULT_WIDTH);
  assert.equal(railWidthForKey('Tab', 336, 1400), undefined);
});

test('stored rail prefs round-trip and malformed values fall back to defaults', () => {
  assert.deepEqual(parseRailPrefs(serializeRailPrefs({ width: 410.4, collapsed: true })), {
    width: 410,
    collapsed: true,
  });
  assert.deepEqual(parseRailPrefs(null), DEFAULT_RAIL_PREFS);
  assert.deepEqual(parseRailPrefs('{not json'), DEFAULT_RAIL_PREFS);
  assert.deepEqual(parseRailPrefs('[1,2]'), { width: RAIL_DEFAULT_WIDTH, collapsed: false });
  assert.deepEqual(parseRailPrefs('{"width":"wide","collapsed":"yes"}'), DEFAULT_RAIL_PREFS);
  assert.deepEqual(parseRailPrefs('{"width":5}'), { width: RAIL_MIN_WIDTH, collapsed: false });
});

test('the rail stacks once its container cannot hold the narrowest rail beside the stage', () => {
  assert.equal(railStacked(Number.POSITIVE_INFINITY), false, 'unmeasured: side by side');
  assert.equal(railStacked(580), false);
  assert.equal(railStacked(579), true, '220 rail + 360 stage no longer fit');
  assert.equal(railStacked(480), true, '900px window with a 420px side nav');
});
