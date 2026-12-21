import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveShortcutBindings } from '../../utils/keyboard-shortcuts-registry.js';

import { shortcutGroups } from './keyboard-shortcuts-reference.js';

const DEFAULTS = resolveShortcutBindings({}, true);

test('the go-to chord for the decisions route reads Needs You', () => {
  const descriptions = shortcutGroups(DEFAULTS, true)
    .flatMap((group) => group.entries)
    .map((e) => e.description);
  assert.ok(descriptions.includes('Go to Needs You'));
  assert.equal(
    descriptions.some((description) => /Decisions/.test(description)),
    false,
  );
});

test('the Find group lists every find key and how to leave the bar', () => {
  const find = shortcutGroups(DEFAULTS, true).find((group) => group.title === 'Find');
  const keys = find?.entries.flatMap((entry) => entry.keys) ?? [];
  for (const key of ['Cmd+F', 'Cmd+G', 'Cmd+Shift+G', 'Enter', 'Shift+Enter', 'Esc'])
    assert.ok(keys.includes(key), key);
  const other = shortcutGroups(resolveShortcutBindings({}, false), false);
  assert.ok(other.some((group) => group.entries.some((entry) => entry.keys.includes('Ctrl+F'))));
});

test('the reference shows a rebound shortcut instead of its default', () => {
  const keysOf = (overrides: Record<string, string>) =>
    shortcutGroups(resolveShortcutBindings(overrides, true), true)
      .flatMap((group) => group.entries)
      .find((entry) => entry.id === 'global.toggleSidebar')?.keys;
  assert.deepEqual(keysOf({}), ['Cmd+B']);
  assert.deepEqual(keysOf({ 'global.toggleSidebar': 'Mod+Alt+S' }), ['Cmd+Option+S']);
});
