import assert from 'node:assert/strict';
import test from 'node:test';

import { shortcutGroups } from '../components/shared/keyboard-shortcuts-reference.js';

import {
  overrideConflict,
  reservedShortcutWarning,
  shortcutConflicts,
} from './keyboard-shortcuts-conflicts.js';
import {
  matchesShortcut,
  resolveShortcutBindings,
  shortcutAction,
} from './keyboard-shortcuts-registry.js';

const ID = 'chat.voiceRecord';
const FIELD = { editable: true, terminal: false };
const TERMINAL = { editable: true, terminal: true };

test('the voice shortcut is listed, rebindable and free of conflicts on every platform', () => {
  assert.equal(shortcutAction(ID)?.customizable, true);
  for (const mac of [true, false]) {
    const bindings = resolveShortcutBindings({}, mac);
    const entry = shortcutGroups(bindings, mac)
      .flatMap(({ entries }) => entries)
      .find(({ id }) => id === ID);
    assert.deepEqual(entry?.keys, [mac ? 'Cmd+Option+V' : 'Ctrl+Alt+V']);
    const clashes = shortcutConflicts(bindings, mac).filter((pair) =>
      pair.some((part) => typeof part === 'object' && part.id === ID),
    );
    assert.deepEqual(clashes, []);
    assert.equal(reservedShortcutWarning('Mod+Alt+V', mac), null);
  }
  assert.equal(overrideConflict(ID, { [ID]: 'Mod+Shift+E' }, true), null);
});

test('the voice shortcut runs while typing, not in a terminal, and follows a rebind', () => {
  // Option+V types a character on a Mac; the chord goes by the key.
  const press = { key: '√', code: 'KeyV', metaKey: true, altKey: true };
  const defaults = resolveShortcutBindings({}, true);
  assert.equal(matchesShortcut(press, ID, defaults, FIELD, true), true);
  assert.equal(matchesShortcut(press, ID, defaults, TERMINAL, true), false);
  assert.equal(matchesShortcut({ ...press, altKey: false }, ID, defaults, FIELD, true), false);
  const rebound = resolveShortcutBindings({ [ID]: 'Mod+Shift+E' }, true);
  assert.equal(matchesShortcut(press, ID, rebound, FIELD, true), false);
  const other = { key: 'E', code: 'KeyE', metaKey: true, shiftKey: true };
  assert.equal(matchesShortcut(other, ID, rebound, FIELD, true), true);
});
