import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SHORTCUT_GROUPS } from './keyboard-shortcuts-reference.js';

test('the go-to chord for the decisions route reads Needs You', () => {
  const descriptions = SHORTCUT_GROUPS.flatMap((group) => group.entries).map((e) => e.description);
  assert.ok(descriptions.includes('Go to Needs You'));
  assert.equal(
    descriptions.some((description) => /Decisions/.test(description)),
    false,
  );
});

test('the Find group lists every find key and how to leave the bar', () => {
  const find = SHORTCUT_GROUPS.find((group) => group.title === 'Find');
  const keys = find?.entries.flatMap((entry) => entry.keys) ?? [];
  for (const key of ['Cmd/Ctrl+F', 'Cmd/Ctrl+G', 'Cmd/Ctrl+Shift+G', 'Enter', 'Shift+Enter', 'Esc'])
    assert.ok(keys.includes(key), key);
});
