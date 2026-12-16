import assert from 'node:assert/strict';
import test from 'node:test';

import { movePaneKey, orderPaneItems, parsePaneOrder, shiftPaneKey } from './pane-order.js';
import { parseSessionTints, sessionTintStyle, withSessionTint } from './session-tint.js';

const id = (k: string) => k;

test('saved pane order applies, unknown panes stay first in natural order', () => {
  assert.deepEqual(orderPaneItems(['a', 'b', 'c', 'd'], ['c', 'a', 'b'], id), ['d', 'c', 'a', 'b']);
  assert.deepEqual(orderPaneItems(['a', 'b'], [], id), ['a', 'b']);
});

test('drag moves a pane into the target position across rows', () => {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.deepEqual(movePaneKey(keys, 'a', 'e'), ['b', 'c', 'd', 'e', 'a', 'f']);
  assert.deepEqual(movePaneKey(keys, 'f', 'b'), ['a', 'f', 'b', 'c', 'd', 'e']);
  assert.deepEqual(movePaneKey(keys, 'a', 'missing'), keys);
});

test('keyboard shift moves one step and clamps at the ends', () => {
  assert.deepEqual(shiftPaneKey(['a', 'b', 'c'], 'b', -1), ['b', 'a', 'c']);
  assert.deepEqual(shiftPaneKey(['a', 'b', 'c'], 'b', 1), ['a', 'c', 'b']);
  assert.deepEqual(shiftPaneKey(['a', 'b', 'c'], 'c', 1), ['a', 'b', 'c']);
});

test('stored pane order and tints drop invalid entries', () => {
  assert.deepEqual(parsePaneOrder('["a","a",1,"",null,"b"]'), ['a', 'b']);
  assert.deepEqual(parsePaneOrder('{"a":1}'), []);
  assert.deepEqual(parseSessionTints('{"x":"blue","y":"neon","":"teal"}'), { x: 'blue' });
  assert.deepEqual(parseSessionTints('["blue"]'), {});
});

test('tint assignment and reset', () => {
  const tinted = withSessionTint({}, 'native:local:s1', 'rose');
  assert.deepEqual(tinted, { 'native:local:s1': 'rose' });
  assert.deepEqual(withSessionTint(tinted, 'native:local:s1', null), {});
  assert.equal(sessionTintStyle('rose'), '--session-accent:#f43f5e;');
  assert.equal(sessionTintStyle(undefined), '');
});
