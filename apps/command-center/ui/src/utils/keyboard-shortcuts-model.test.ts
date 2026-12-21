import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeShellHashPath, SHELL_NAV_ITEMS } from '../components/app-shell-nav-model.js';
import { isCopilotOverlayShortcutKey } from '../components/chat/copilot-overlay-trigger.js';
import { isSplitDrawerShortcutKey } from '../components/chat/native-session-steer-model.js';
import { isCommandPaletteShortcutKey } from '../components/shared/command-palette-shortcut.js';
import { SHORTCUT_GROUPS } from '../components/shared/keyboard-shortcuts-reference.js';
import { slotViewKeyboardAction } from '../components/slot-view/slot-view-keyboard-model.js';

import { resolveHistoryShortcutDirection } from './history-shortcuts.js';
import {
  CHORD_ROUTES,
  CHORD_TIMEOUT_MS,
  findShortcutKey,
  isTerminalReleaseKey,
  type ShortcutKeyEvent,
  stepFindShortcut,
  stepGlobalShortcut,
  workbenchShortcut,
} from './keyboard-shortcuts-model.js';

const PAGE = { editable: false, terminal: false };
const FIELD = { editable: true, terminal: false };
const XTERM = { editable: true, terminal: true };
const RAIL = { ...PAGE, control: false };

const press = (key: string, more: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
  key,
  ...more,
});
const global = (event: ShortcutKeyEvent, focus = PAGE) =>
  stepGlobalShortcut(null, event, focus, 0).action.kind;

test('g then a page key navigates, within the chord timeout only', () => {
  for (const [key, route] of Object.entries(CHORD_ROUTES)) {
    const started = stepGlobalShortcut(null, press('g'), PAGE, 1_000);
    assert.deepEqual(started, { action: { kind: 'start-chord' }, chordStartedAt: 1_000 });
    const at = (ms: number) =>
      stepGlobalShortcut(started.chordStartedAt, press(key), PAGE, 1_000 + ms);
    assert.deepEqual(at(CHORD_TIMEOUT_MS), {
      action: { kind: 'navigate', route },
      chordStartedAt: null,
    });
    assert.equal(at(CHORD_TIMEOUT_MS + 1).action.kind, 'none', `${key} after the timeout`);
  }
});

test('every chord opens a page the shell has', () => {
  const routes: readonly string[] = SHELL_NAV_ITEMS.map((item) => item.route);
  for (const route of Object.values(CHORD_ROUTES))
    assert.ok(routes.includes(normalizeShellHashPath(route)), route);
});

test('another key ends a chord and keeps its own meaning; a modifier alone does not end it', () => {
  assert.deepEqual(stepGlobalShortcut(0, press('i'), PAGE, 10), {
    action: { kind: 'focus-input' },
    chordStartedAt: null,
  });
  assert.equal(stepGlobalShortcut(0, press('x'), PAGE, 10).chordStartedAt, null);
  assert.equal(stepGlobalShortcut(0, press('Shift'), PAGE, 10).chordStartedAt, 0);
  // Focus moved into a field mid-chord: the letter is text.
  assert.deepEqual(stepGlobalShortcut(0, press('s'), FIELD, 10), {
    action: { kind: 'none' },
    chordStartedAt: null,
  });
});

test('bare keys belong to a text field and to a terminal', () => {
  for (const key of ['i', '/', 'g', '?']) {
    assert.notEqual(global(press(key)), 'none', key);
    assert.equal(global(press(key), FIELD), 'none', `${key} in a field`);
    assert.equal(global(press(key), XTERM), 'none', `${key} in a terminal`);
    assert.equal(global(press(key, { repeat: true })), 'none', `${key} held down`);
    assert.equal(global(press(key, { defaultPrevented: true })), 'none', `${key} taken`);
    assert.equal(global(press(key, { isComposing: true })), 'none', `${key} in an IME`);
  }
  for (const key of ['j', 'k', 'f', '1', 'Enter', 'ArrowDown']) {
    assert.notEqual(workbenchShortcut(press(key), RAIL).kind, 'none', key);
    assert.equal(workbenchShortcut(press(key), { ...FIELD, control: false }).kind, 'none', key);
    assert.equal(workbenchShortcut(press(key), { ...XTERM, control: false }).kind, 'none', key);
  }
});

test('Shift+Escape leaves a field or terminal, and returns to the input from the page', () => {
  const toggle = press('Escape', { shiftKey: true });
  assert.equal(global(toggle), 'focus-input');
  assert.equal(global(toggle, FIELD), 'leave-input');
  assert.equal(global(toggle, XTERM), 'leave-input');
  // A menu that closed on the same press does not keep it.
  assert.equal(global({ ...toggle, defaultPrevented: true }, FIELD), 'leave-input');
  assert.equal(global(press('Escape'), FIELD), 'none');
});

test('Cmd+Shift+L and Ctrl+Shift+L focus the input, and leave a terminal', () => {
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
    const chord = press('L', { ...modifier, shiftKey: true });
    assert.equal(global(chord), 'focus-input');
    assert.equal(global(chord, FIELD), 'focus-input');
    assert.equal(global(chord, XTERM), 'leave-input');
    assert.equal(global(press('l', modifier)), 'none', 'the browser keeps its address bar key');
  }
});

test('a terminal releases only its two ways out', () => {
  assert.ok(isTerminalReleaseKey(press('Escape', { shiftKey: true })));
  assert.ok(isTerminalReleaseKey(press('l', { ctrlKey: true, shiftKey: true })));
  for (const event of [
    press('Escape'),
    press('c', { ctrlKey: true }),
    press('l', { ctrlKey: true }),
    press('b', { ctrlKey: true }),
    press('L', { shiftKey: true }),
    press('Escape', { altKey: true, shiftKey: true }),
    ...['i', '/', 'j', 'k', 'g', '?', 'f', '1'].map((key) => press(key)),
  ])
    assert.equal(isTerminalReleaseKey(event), false, JSON.stringify(event));
});

test('find keys are Cmd on a Mac and Ctrl elsewhere, from a page, a field or a composer', () => {
  for (const [mac, modifier, other] of [
    [true, { metaKey: true }, { ctrlKey: true }],
    [false, { ctrlKey: true }, { metaKey: true }],
  ] as const) {
    for (const focus of [PAGE, FIELD]) {
      assert.equal(stepFindShortcut(press('f', modifier), focus, mac), 'open');
      assert.equal(stepFindShortcut(press('F', modifier), focus, mac), 'open', 'Caps Lock');
      assert.equal(stepFindShortcut(press('g', modifier), focus, mac), 'next');
      assert.equal(
        stepFindShortcut(press('G', { ...modifier, shiftKey: true }), focus, mac),
        'previous',
      );
    }
    // The other platform's modifier is the editor's: Ctrl+F moves the caret in a Mac text field.
    assert.equal(stepFindShortcut(press('f', other), FIELD, mac), null);
    assert.equal(stepFindShortcut(press('f', { ...modifier, ...other }), PAGE, mac), null);
    assert.equal(stepFindShortcut(press('f', { ...modifier, altKey: true }), PAGE, mac), null);
    assert.equal(stepFindShortcut(press('F', { ...modifier, shiftKey: true }), PAGE, mac), null);
    assert.equal(stepFindShortcut(press('f'), PAGE, mac), null);
  }
  // Held down, Cmd+G keeps stepping but Cmd+F opens once. An editor's own find keeps its key.
  assert.equal(stepFindShortcut(press('g', { metaKey: true, repeat: true }), PAGE, true), 'next');
  assert.equal(stepFindShortcut(press('f', { metaKey: true, repeat: true }), PAGE, true), null);
  assert.equal(
    stepFindShortcut(press('f', { metaKey: true, defaultPrevented: true }), FIELD, true),
    null,
  );
  assert.equal(
    stepFindShortcut(press('f', { metaKey: true, isComposing: true }), FIELD, true),
    null,
  );
  // Find is not one of the page's own shortcuts, which leave modified keys alone.
  assert.equal(global(press('f', { metaKey: true })), 'none');
});

test('a terminal gives up the find keys: all three on a Mac, only Ctrl+F elsewhere', () => {
  for (const key of ['f', 'g', 'G']) {
    const cmd = press(key, { metaKey: true, shiftKey: key === 'G' });
    assert.ok(isTerminalReleaseKey(cmd, true), key);
    assert.notEqual(stepFindShortcut(cmd, XTERM, true), null, key);
    // On a Mac, Ctrl+F and Ctrl+G are the shell's.
    const ctrl = press(key, { ctrlKey: true, shiftKey: key === 'G' });
    assert.equal(isTerminalReleaseKey(ctrl, true), false, `${key} on a Mac`);
    assert.equal(stepFindShortcut(ctrl, XTERM, true), null, `${key} on a Mac`);
  }
  const ctrlF = press('f', { ctrlKey: true });
  assert.ok(isTerminalReleaseKey(ctrlF, false));
  assert.equal(stepFindShortcut(ctrlF, XTERM, false), 'open');
  for (const event of [
    press('g', { ctrlKey: true }),
    press('G', { ctrlKey: true, shiftKey: true }),
    press('f', { metaKey: true }),
  ]) {
    assert.equal(isTerminalReleaseKey(event, false), false, JSON.stringify(event));
    assert.equal(stepFindShortcut(event, XTERM, false), null, JSON.stringify(event));
  }
  // Out of a terminal, Ctrl+G steps through matches off a Mac.
  assert.equal(stepFindShortcut(press('g', { ctrlKey: true }), FIELD, false), 'next');
  assert.equal(findShortcutKey(press('f', { metaKey: true }), true), 'open');
});

test('workbench keys step, open, search and switch panes', () => {
  const run = (event: ShortcutKeyEvent, focus = RAIL) => workbenchShortcut(event, focus);
  for (const event of [
    press('j'),
    press('ArrowDown'),
    press('”', { altKey: true, code: 'BracketRight' }),
  ])
    assert.deepEqual(run(event), { kind: 'step-row', direction: 1 });
  for (const event of [
    press('k'),
    press('ArrowUp'),
    press('“', { altKey: true, code: 'BracketLeft' }),
  ])
    assert.deepEqual(run(event), { kind: 'step-row', direction: -1 });
  assert.deepEqual(run(press('j', { repeat: true })), { kind: 'step-row', direction: 1 });
  assert.deepEqual(run(press('Enter')), { kind: 'open-row' });
  assert.deepEqual(run(press('f')), { kind: 'focus-search' });
  assert.deepEqual(run(press('5')), { kind: 'select-pane', index: 4 });
  assert.deepEqual(run(press('6')), { kind: 'none' });
  // A focused button keeps Enter and the arrows; `g f` was already taken by the page.
  const control = { ...RAIL, control: true };
  assert.deepEqual(run(press('Enter'), control), { kind: 'none' });
  assert.deepEqual(run(press('ArrowDown'), control), { kind: 'none' });
  assert.deepEqual(run(press('j'), control), { kind: 'step-row', direction: 1 });
  assert.deepEqual(run(press('f', { defaultPrevented: true })), { kind: 'none' });
});

test('no new shortcut takes a key that already means something, and none of those is taken', () => {
  const existing = ['k', 'j', 'd', 'b', 's', '[', ']'].flatMap((key) => [
    press(key, { metaKey: true }),
    press(key, { ctrlKey: true }),
    press(key, { metaKey: true, shiftKey: true }),
    press(key, { ctrlKey: true, shiftKey: true }),
  ]);
  for (const event of existing) {
    assert.equal(global(event), 'none', JSON.stringify(event));
    assert.equal(workbenchShortcut(event, RAIL).kind, 'none', JSON.stringify(event));
    for (const mac of [true, false]) {
      assert.equal(isTerminalReleaseKey(event, mac), false, JSON.stringify(event));
      assert.equal(stepFindShortcut(event, PAGE, mac), null, JSON.stringify(event));
    }
  }
  const added = [
    ...['i', '/', 'g', '?', 'j', 'k', 'f', '1', 'Enter', 'ArrowDown', 'ArrowUp'].map((key) =>
      press(key),
    ),
    press('Escape', { shiftKey: true }),
    press('L', { metaKey: true, shiftKey: true }),
    press('L', { ctrlKey: true, shiftKey: true }),
    ...['f', 'g'].flatMap((key) => [press(key, { metaKey: true }), press(key, { ctrlKey: true })]),
    press('G', { metaKey: true, shiftKey: true }),
    press('G', { ctrlKey: true, shiftKey: true }),
  ];
  for (const event of added) {
    const label = JSON.stringify(event);
    assert.equal(isCommandPaletteShortcutKey(event), false, label);
    assert.equal(isCopilotOverlayShortcutKey(event), false, label);
    assert.equal(isSplitDrawerShortcutKey(event), false, label);
    assert.equal(resolveHistoryShortcutDirection(event), null, label);
    const slot = slotViewKeyboardAction({
      key: event.key,
      code: '',
      metaKey: Boolean(event.metaKey),
      ctrlKey: Boolean(event.ctrlKey),
      shiftKey: Boolean(event.shiftKey),
      altKey: false,
      inTerminal: false,
      inEditable: false,
      hasSlotId: true,
      modalOpen: false,
      slotSwitcherCount: 3,
      newFilePrompt: false,
    });
    assert.equal(slot.kind, 'none', label);
  }
});

test('the shortcuts reference lists its six groups and every chord', () => {
  assert.deepEqual(
    SHORTCUT_GROUPS.map((group) => group.title),
    ['Global', 'Navigation', 'Find', 'Sessions & Input', 'Terminal', 'Slot View'],
  );
  const keys = SHORTCUT_GROUPS.flatMap((group) => group.entries.flatMap((entry) => entry.keys));
  for (const key of Object.keys(CHORD_ROUTES)) assert.ok(keys.includes(`g ${key}`), key);
});
