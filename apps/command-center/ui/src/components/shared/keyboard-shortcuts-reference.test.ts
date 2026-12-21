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
