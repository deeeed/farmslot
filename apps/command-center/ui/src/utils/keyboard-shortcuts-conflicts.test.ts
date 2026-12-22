import assert from 'node:assert/strict';
import test from 'node:test';

import {
  matchesShortcutSearch,
  overrideConflict,
  reservedShortcutWarning,
} from './keyboard-shortcuts-conflicts.js';
import { shortcutAction } from './keyboard-shortcuts-registry.js';

test('an override that takes another action’s chord is refused, naming the holder', () => {
  assert.equal(
    overrideConflict('global.toggleSidebar', { 'global.toggleSidebar': 'Mod+E' }, true),
    null,
  );
  assert.equal(
    overrideConflict('global.toggleSidebar', { 'global.toggleSidebar': 'Mod+K' }, true),
    'Cmd+K is already Command Palette. Rebind that one first.',
  );
  // Fixed keys count too: Alt+Shift+W closes every pane of the Sessions grid.
  assert.match(
    overrideConflict('nav.goto1', { 'nav.goto1': 'Alt+Shift+W' }, true) ?? '',
    /Sessions grid/,
  );
  // The browser-tab alternates are taken as well.
  assert.match(overrideConflict('nav.back', { 'nav.back': 'Alt+3' }, true) ?? '', /Sessions/);
  assert.match(overrideConflict('nav.back', { 'nav.back': 'Alt+W' }, true) ?? '', /Close the top/);
  // Resetting a default another action took meanwhile is refused as well.
  assert.match(
    overrideConflict('global.commandPalette', { 'global.toggleSidebar': 'Mod+K' }, true) ?? '',
    /Toggle App Sidebar/,
  );
});

test('a Mac Control chord that becomes another action’s chord off a Mac is refused', () => {
  assert.equal(
    overrideConflict('global.commandPalette', { 'global.commandPalette': 'Ctrl+J' }, true),
    'Ctrl+J is already Co-Pilot drawer off a Mac. Rebind that one first.',
  );
  // The Mac-only Cmd+D alias exists only on a Mac.
  assert.match(
    overrideConflict('nav.goto1', { 'nav.goto1': 'Mod+D' }, true) ?? '',
    /on a Mac|outside text/,
  );
});

test('reserved keys warn, and search matches names, groups and keys', () => {
  assert.match(reservedShortcutWarning('Mod+W', true) ?? '', /browser keeps it/);
  assert.match(reservedShortcutWarning('Ctrl+C', true) ?? '', /interrupts/);
  assert.match(reservedShortcutWarning('Mod+B', false) ?? '', /tmux prefix/);
  assert.equal(reservedShortcutWarning('Mod+B', true), null);
  const sidebar = shortcutAction('global.toggleSidebar');
  assert.ok(sidebar);
  assert.ok(matchesShortcutSearch(sidebar, ['Cmd+B'], 'cmd+b'));
  assert.ok(matchesShortcutSearch(sidebar, ['Cmd+B'], 'SIDEBAR'));
  assert.equal(matchesShortcutSearch(sidebar, ['Cmd+B'], 'palette'), false);
});
