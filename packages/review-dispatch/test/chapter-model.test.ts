import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChapterModelChoice } from '../src/index.js';

test('a chapter model is one free choice with the gateway default behind it', () => {
  const choice = new ChapterModelChoice();
  choice.show(null, 'litellm/fast');
  const [row] = choice.picker.rows;
  assert.equal(choice.picker.rows.length, 1);
  assert.equal(choice.picker.catalog.runners[0]!.defaultModel, 'litellm/fast');
  assert.deepEqual([choice.model, choice.changed, choice.error], [null, false, '']);

  choice.picker.setModel(row!.id, 'omlx/qwen');
  assert.deepEqual([choice.model, choice.changed, choice.error], ['omlx/qwen', true, '']);
  choice.show('omlx/qwen', null);
  assert.equal(choice.changed, false);
});

test('an unfinished chapter model is refused and kept until the saved one changes', () => {
  const choice = new ChapterModelChoice();
  choice.show('litellm/a', null);
  choice.picker.setModel(choice.picker.rows[0]!.id, 'qwen');
  assert.match(choice.error, /provider\/model/);
  choice.show('litellm/a', 'litellm/fast');
  assert.equal(choice.model, 'qwen');
  choice.show('litellm/b', 'litellm/fast');
  assert.deepEqual([choice.model, choice.error], ['litellm/b', '']);
});
