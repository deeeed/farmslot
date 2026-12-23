import assert from 'node:assert/strict';
import { test } from 'node:test';

import { choiceForKey } from './planning-choice-buttons.js';

test('arrow keys step through the usable options, and numbers pick by place', () => {
  const nodes = ['a', 'b', 'c'];
  assert.equal(choiceForKey('ArrowRight', nodes, 'a'), 'b');
  assert.equal(choiceForKey('ArrowDown', nodes, 'c'), 'a');
  assert.equal(choiceForKey('ArrowLeft', nodes, 'a'), 'c');
  assert.equal(choiceForKey('ArrowRight', nodes, 'a', ['b']), 'c', 'an unavailable one is skipped');
  assert.equal(choiceForKey('ArrowLeft', nodes, 'gone'), 'c');
  assert.equal(choiceForKey('ArrowRight', nodes, 'gone'), 'a');
  assert.equal(choiceForKey('3', nodes, 'a'), 'c');
  assert.equal(choiceForKey('2', nodes, 'a', ['b']), undefined);
  assert.equal(choiceForKey('4', nodes, 'a'), undefined);
  assert.equal(choiceForKey('Enter', nodes, 'a'), undefined, 'the button itself has it');
  assert.equal(choiceForKey('ArrowUp', nodes, 'a', nodes), undefined);
});
