import assert from 'node:assert/strict';
import test from 'node:test';

import { heldJumpModifier } from '../components/app-shell/jump-hold.js';
import { normalizeShellHashPath, SHELL_NAV_ITEMS } from '../components/app-shell-nav-model.js';
import {
  isCommandPaletteShortcutKey,
  isCopilotOverlayShortcutKey,
} from '../components/shared/command-palette-shortcut.js';
import { shortcutGroups } from '../components/shared/keyboard-shortcuts-reference.js';
import { slotViewKeyboardAction } from '../components/slot-view/slot-view-keyboard-model.js';

import { resolveHistoryShortcutDirection } from './history-shortcuts.js';
import { chordKeyOf } from './keyboard-chord.js';
import { chordFromEvent } from './keyboard-chord.js';
import { shortcutConflicts } from './keyboard-shortcuts-conflicts.js';
import {
  CHORD_TIMEOUT_MS,
  findShortcutKey,
  isCloseLayerKey,
  isTerminalReleaseKey,
  type ShortcutKeyEvent,
  stepFindShortcut,
  stepGlobalShortcut,
  workbenchShortcut,
} from './keyboard-shortcuts-model.js';
import {
  CHORD_ROUTES,
  DEFAULT_SHORTCUT_BINDINGS,
  effectiveShortcutBindings,
  NUMBERED_ROUTES,
  resolveShortcutBindings,
  type ShortcutFocus,
  shownChord,
} from './keyboard-shortcuts-registry.js';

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

test('Cmd+Shift+L on a Mac and Ctrl+Shift+L elsewhere focus the input, and leave a terminal', () => {
  for (const [mac, modifier] of [
    [true, { metaKey: true }],
    [false, { ctrlKey: true }],
  ] as const) {
    const run = (event: ShortcutKeyEvent, focus = PAGE) =>
      stepGlobalShortcut(null, event, focus, 0, mac).action.kind;
    const chord = press('L', { ...modifier, shiftKey: true });
    assert.equal(run(chord), 'focus-input');
    assert.equal(run(chord, FIELD), 'focus-input');
    assert.equal(run(chord, XTERM), 'leave-input');
    assert.equal(run(press('l', modifier)), 'none', 'the browser keeps its address bar key');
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

test('no two shortcuts answer to one chord by default, on a Mac or elsewhere', () => {
  for (const mac of [true, false])
    assert.deepEqual(
      shortcutConflicts(resolveShortcutBindings({}, mac), mac).map(([a, b, chord]) => [
        a.id,
        b.id,
        chord,
      ]),
      [],
    );
});

test('Cmd+B toggles the app sidebar from a page or a field; Cmd+Shift+B is the Slot View file sidebar', () => {
  const run = (event: ShortcutKeyEvent, focus = PAGE, mac = true) =>
    stepGlobalShortcut(null, event, focus, 0, mac).action.kind;
  assert.equal(run(press('b', { metaKey: true })), 'toggle-sidebar');
  assert.equal(run(press('b', { metaKey: true }), FIELD), 'toggle-sidebar');
  assert.equal(run(press('b', { ctrlKey: true }), PAGE, false), 'toggle-sidebar');
  assert.equal(run(press('B', { metaKey: true, shiftKey: true })), 'none');
  assert.equal(run(press('b', { metaKey: true, repeat: true })), 'none');
  const slot = (more: Partial<ShortcutKeyEvent>) =>
    slotViewKeyboardAction(
      {
        key: 'b',
        code: 'KeyB',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        inTerminal: false,
        inEditable: false,
        hasSlotId: true,
        modalOpen: false,
        slotSwitcherCount: 2,
        newFilePrompt: false,
        ...more,
      },
      true,
    ).kind;
  assert.equal(slot({ metaKey: true }), 'none');
  assert.equal(slot({ key: 'B', metaKey: true, shiftKey: true }), 'toggle-sidebar');
});

test('Mod+U opens Subscriptions, and only the chord the operator chose once rebound', () => {
  const run = (event: ShortcutKeyEvent, mac: boolean, overrides = {}) =>
    stepGlobalShortcut(null, event, PAGE, 0, mac, resolveShortcutBindings(overrides, mac)).action
      .kind;
  assert.equal(run(press('u', { metaKey: true }), true), 'toggle-subscriptions');
  assert.equal(run(press('u', { ctrlKey: true }), false), 'toggle-subscriptions');
  const rebound = { 'global.subscriptions': 'Mod+Shift+U' };
  assert.equal(run(press('u', { metaKey: true }), true, rebound), 'none');
  assert.equal(
    run(press('U', { metaKey: true, shiftKey: true }), true, rebound),
    'toggle-subscriptions',
  );
});

test('tmux keeps Ctrl+B: a Mac terminal hands Cmd+B to the page, other terminals keep Ctrl+B', () => {
  const ctrlB = press('b', { ctrlKey: true, code: 'KeyB' });
  for (const mac of [true, false]) {
    assert.equal(isTerminalReleaseKey(ctrlB, mac), false, `mac ${mac}`);
    assert.equal(stepGlobalShortcut(null, ctrlB, XTERM, 0, mac).action.kind, 'none');
  }
  const cmdB = press('b', { metaKey: true, code: 'KeyB' });
  assert.equal(isTerminalReleaseKey(cmdB, true), true);
  assert.equal(stepGlobalShortcut(null, cmdB, XTERM, 0, true).action.kind, 'toggle-sidebar');
  // Rebinding the app sidebar to Ctrl+B on a Mac still leaves a terminal its prefix.
  const rebound = resolveShortcutBindings({ 'global.toggleSidebar': 'Ctrl+B' }, true);
  assert.equal(isTerminalReleaseKey(ctrlB, true, rebound), false);
  assert.equal(stepGlobalShortcut(null, ctrlB, XTERM, 0, true, rebound).action.kind, 'none');
  assert.equal(
    stepGlobalShortcut(null, ctrlB, PAGE, 0, true, rebound).action.kind,
    'toggle-sidebar',
  );
});

test('Cmd+1 to Cmd+9 open the sidebar routes in order, from a text field too', () => {
  assert.deepEqual(
    NUMBERED_ROUTES.map(({ label }) => label),
    ['Home', 'Fleet', 'Needs You', 'Sessions', 'Plan', 'Runs', 'PRs', 'Drops', 'Evals'],
  );
  NUMBERED_ROUTES.forEach(({ route }, index) => {
    const digit = String(index + 1);
    for (const focus of [PAGE, FIELD])
      assert.deepEqual(
        stepGlobalShortcut(null, press(digit, { metaKey: true }), focus, 0, true).action,
        { kind: 'navigate', route },
      );
    assert.deepEqual(
      stepGlobalShortcut(null, press(digit, { ctrlKey: true }), FIELD, 0, false).action,
      { kind: 'navigate', route },
    );
    // Off a Mac a terminal keeps Ctrl+digit; Shift+Cmd+digit is no route key.
    assert.equal(
      stepGlobalShortcut(null, press(digit, { ctrlKey: true }), XTERM, 0, false).action.kind,
      'none',
    );
    assert.equal(
      stepGlobalShortcut(
        null,
        press('!', { metaKey: true, shiftKey: true, code: `Digit${digit}` }),
        PAGE,
        0,
        true,
      ).action.kind,
      'none',
    );
  });
  assert.equal(
    stepGlobalShortcut(null, press('0', { metaKey: true }), PAGE, 0, true).action.kind,
    'none',
  );
});

test('Option+1 to Option+9 open them from the page, whatever the layout types; a field keeps them', () => {
  ['¡', '™', '£', '¢', '∞', '§', '¶', '•', 'ª'].forEach((typed, index) => {
    const event = press(typed, { altKey: true, code: `Digit${index + 1}` });
    for (const mac of [true, false])
      assert.deepEqual(stepGlobalShortcut(null, event, PAGE, 0, mac).action, {
        kind: 'navigate',
        route: NUMBERED_ROUTES[index]!.route,
      });
    // A layout where Option+digit types a letter still jumps by the key's place.
    assert.equal(global({ ...event, key: 'l' }), 'navigate');
    for (const focus of [FIELD, XTERM]) assert.equal(global(event, focus), 'none');
    assert.equal(global({ ...event, shiftKey: true }), 'none');
  });
});

test('the shown key is the one this window receives; an operator’s own choice always shows', () => {
  const shown = (overrides: Record<string, string>, id: string, appWindow: boolean) =>
    shownChord(resolveShortcutBindings(overrides, true).get(id) ?? [], appWindow);
  assert.equal(shown({}, 'nav.goto1', true), 'Mod+1');
  assert.equal(shown({}, 'nav.goto1', false), 'Alt+1');
  assert.equal(shown({}, 'global.closeTopmost', false), 'Alt+W');
  assert.equal(shown({}, 'global.commandBar', false), 'Mod+K');
  // A browser keeps Cmd+Shift+T, and macOS may keep Cmd+H.
  assert.equal(shown({}, 'global.quickShell', true), 'Mod+Shift+T');
  assert.equal(shown({}, 'global.quickShell', false), 'Alt+Shift+T');
  assert.equal(shown({ 'nav.goto1': 'Mod+9' }, 'nav.goto1', false), 'Mod+9');
  assert.equal(shown({ 'nav.goto1': 'Mod+Shift+1' }, 'nav.goto1', true), 'Mod+Shift+1');
});

test('Cmd+W and Option+W close a layer; Ctrl+W stays the shell’s and Option+W a field’s', () => {
  const at = (focus: typeof PAGE, overlayField = false) => ({ ...focus, overlayField });
  const cmdW = press('w', { metaKey: true, code: 'KeyW' });
  const ctrlW = press('w', { ctrlKey: true, code: 'KeyW' });
  const optionW = press('∑', { altKey: true, code: 'KeyW' });
  for (const focus of [PAGE, FIELD, XTERM]) {
    assert.equal(isCloseLayerKey(cmdW, at(focus), true), true);
    assert.equal(isCloseLayerKey(ctrlW, at(focus), true), false, 'Ctrl+W on a Mac');
  }
  assert.equal(isTerminalReleaseKey(cmdW, true), true);
  assert.equal(isCloseLayerKey(optionW, at(PAGE), true), true);
  assert.equal(isCloseLayerKey(optionW, at(FIELD), true), false);
  assert.equal(isCloseLayerKey(optionW, at(FIELD, true), true), true, 'the palette’s own box');
  assert.equal(isCloseLayerKey(optionW, at(XTERM), true), false);
  // Clear grid keeps its own chord.
  assert.equal(isCloseLayerKey({ ...optionW, shiftKey: true }, at(PAGE), true), false);
  // Off a Mac Ctrl+W is the page's close key, but never a terminal's, even when bound on purpose.
  assert.equal(isCloseLayerKey(ctrlW, at(PAGE), false), true);
  const bound = resolveShortcutBindings({ 'find.open': 'Mod+W' }, false);
  for (const bindings of [DEFAULT_SHORTCUT_BINDINGS, bound]) {
    assert.equal(isCloseLayerKey(ctrlW, at(XTERM), false, bindings), false);
    assert.equal(isTerminalReleaseKey(ctrlW, false, bindings), false);
  }
});

test('only a lone Cmd (Ctrl off a Mac) or Option starts a jump hold', () => {
  assert.equal(heldJumpModifier(press('Meta', { metaKey: true }), true), 'Mod');
  assert.equal(heldJumpModifier(press('Meta', { metaKey: true }), false), null);
  assert.equal(heldJumpModifier(press('Control', { ctrlKey: true }), false), 'Mod');
  assert.equal(heldJumpModifier(press('Alt', { altKey: true }), true), 'Alt');
  assert.equal(heldJumpModifier(press('Alt', { altKey: true, metaKey: true }), true), null);
  assert.equal(heldJumpModifier(press('1', { altKey: true }), true), null);
});

test('a rebound shortcut replaces its default everywhere it is read', () => {
  const bindings = resolveShortcutBindings(
    { 'global.toggleSidebar': 'Mod+Alt+S', 'find.open': 'Mod+Shift+F', 'nav.back': 'Mod+Alt+Left' },
    true,
  );
  const run = (event: ShortcutKeyEvent) =>
    stepGlobalShortcut(null, event, PAGE, 0, true, bindings).action.kind;
  assert.equal(run(press('ß', { metaKey: true, altKey: true, code: 'KeyS' })), 'toggle-sidebar');
  assert.equal(run(press('b', { metaKey: true })), 'none');
  assert.equal(
    stepFindShortcut(press('F', { metaKey: true, shiftKey: true }), PAGE, true, bindings),
    'open',
  );
  assert.equal(stepFindShortcut(press('f', { metaKey: true }), PAGE, true, bindings), null);
  const back = { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, altKey: true };
  assert.equal(resolveHistoryShortcutDirection(back, true, bindings), 'back');
  assert.equal(resolveHistoryShortcutDirection({ key: '[', metaKey: true }, true, bindings), null);
  // Unknown actions, fixed ones and unreadable chords keep the defaults.
  const ignored = resolveShortcutBindings(
    { 'nav.chord.fleet': 'Mod+E', 'future.action': 'Mod+E', 'global.copilot': 'Mod+Nope' },
    true,
  );
  assert.deepEqual(ignored, resolveShortcutBindings({}, true));
});

test('the shortcuts reference lists its six groups and every chord', () => {
  const groups = shortcutGroups(DEFAULT_SHORTCUT_BINDINGS, false);
  assert.deepEqual(
    groups.map((group) => group.title),
    ['Global', 'Navigation', 'Find', 'Sessions & Input', 'Terminal', 'Slot View'],
  );
  const keys = groups.flatMap((group) => group.entries.flatMap((entry) => entry.keys));
  for (const key of Object.keys(CHORD_ROUTES)) assert.ok(keys.includes(`g ${key}`), key);
});

test('a terminal keeps Ctrl+B and Ctrl+C whatever an override binds to them', () => {
  for (const mac of [true, false]) {
    const ctrl = mac ? 'Ctrl' : 'Mod';
    const bindings = resolveShortcutBindings(
      { 'find.open': `${ctrl}+B`, 'input.focusAnywhere': `${ctrl}+C` },
      mac,
    );
    for (const key of ['b', 'c']) {
      const press_ = press(key, { ctrlKey: true, code: `Key${key.toUpperCase()}` });
      assert.equal(isTerminalReleaseKey(press_, mac, bindings), false, `${key} mac ${mac}`);
      assert.equal(stepFindShortcut(press_, XTERM, mac, bindings), null);
      assert.equal(stepGlobalShortcut(null, press_, XTERM, 0, mac, bindings).action.kind, 'none');
    }
    // Outside a terminal the override still works.
    assert.equal(stepFindShortcut(press('b', { ctrlKey: true }), PAGE, mac, bindings), 'open');
  }
});

test('the front-door keys open their surface from a page, a field and a Mac terminal', () => {
  const surface = (event: ShortcutKeyEvent, focus: ShortcutFocus, mac = true) => {
    const { action } = stepGlobalShortcut(null, event, focus, 0, mac);
    return action.kind === 'front-door' ? action.surface : action.kind;
  };
  const keys: Array<[ShortcutKeyEvent, string]> = [
    [press('k', { metaKey: true, code: 'KeyK' }), 'bar'],
    [press('j', { metaKey: true, code: 'KeyJ' }), 'bar'],
    [press('i', { metaKey: true, code: 'KeyI' }), 'idea'],
    [press('T', { metaKey: true, shiftKey: true, code: 'KeyT' }), 'shell'],
    [press('h', { metaKey: true, code: 'KeyH' }), 'fleet'],
  ];
  for (const [event, opens] of keys)
    for (const focus of [PAGE, FIELD, XTERM]) assert.equal(surface(event, focus), opens);
  // The shell keeps its own Control keys, on a Mac and off it.
  for (const key of ['k', 'j', 'i', 'h']) {
    const event = press(key, { ctrlKey: true, code: `Key${key.toUpperCase()}` });
    for (const mac of [true, false]) assert.equal(surface(event, XTERM, mac), 'none');
  }
});

test('Command Palette and Co-Pilot open from a Mac terminal with Cmd only', () => {
  const ctrlB = resolveShortcutBindings({ 'global.commandPalette': 'Ctrl+B' }, true);
  assert.equal(
    isCommandPaletteShortcutKey(
      press('K', { metaKey: true, shiftKey: true }),
      true,
      DEFAULT_SHORTCUT_BINDINGS,
      XTERM,
    ),
    true,
  );
  assert.equal(
    isCommandPaletteShortcutKey(press('b', { ctrlKey: true }), true, ctrlB, XTERM),
    false,
  );
  assert.equal(isCommandPaletteShortcutKey(press('b', { ctrlKey: true }), true, ctrlB, PAGE), true);
  assert.equal(
    isCopilotOverlayShortcutKey(
      press('J', { ctrlKey: true, shiftKey: true }),
      false,
      DEFAULT_SHORTCUT_BINDINGS,
      XTERM,
    ),
    false,
  );
  assert.equal(
    isCopilotOverlayShortcutKey(
      press('J', { ctrlKey: true, shiftKey: true }),
      false,
      DEFAULT_SHORTCUT_BINDINGS,
      FIELD,
    ),
    true,
  );
});

test('AltGr text never runs a shortcut, even where it arrives as Ctrl+Alt', () => {
  const bindings = resolveShortcutBindings({}, false);
  const altGr = (key: string, code: string) => ({
    ...press(key, { ctrlKey: true, altKey: true, code }),
    getModifierState: (state: string) => state === 'AltGraph',
  });
  assert.equal(
    stepGlobalShortcut(null, altGr('ń', 'KeyN'), FIELD, 0, false, bindings).action.kind,
    'none',
  );
  assert.equal(
    stepGlobalShortcut(
      null,
      press('n', { ctrlKey: true, altKey: true, code: 'KeyN' }),
      FIELD,
      0,
      false,
      bindings,
    ).action.kind,
    'new-session',
  );
  assert.equal(chordFromEvent(altGr('ń', 'KeyN'), false), null);
});

test('with Option, digits and W go by their place on the keyboard', () => {
  const at = (code: string, key: string, more = {}) =>
    chordKeyOf({ code, key, altKey: true, ...more });
  assert.equal(at('KeyW', 'z'), 'W', 'AZERTY');
  assert.equal(at('KeyZ', 'w'), 'Z', 'and not the key that says W there');
  assert.equal(at('KeyA', 'q'), 'Q', 'other letters stay as typed');
  assert.equal(at('KeyW', 'z', { shiftKey: true }), 'Z', 'so does Alt+Shift');
  assert.equal(at('Digit1', '&'), '1');
  assert.equal(at('Numpad1', '1'), null, 'Alt with the number pad types a character');
  assert.equal(chordKeyOf({ code: 'Numpad1', key: '1', metaKey: true }), '1');
});

test('a new default gives way to a chord an operator chose before', () => {
  const bindings = effectiveShortcutBindings({ 'nav.goto1': 'Alt+W', 'find.open': 'Alt+2' }, true);
  assert.deepEqual(bindings.get('nav.goto1'), ['Alt+W']);
  assert.deepEqual(bindings.get('global.closeTopmost'), ['Mod+W']);
  assert.deepEqual(bindings.get('nav.goto2'), ['Mod+2']);
  assert.deepEqual(effectiveShortcutBindings({}, true), resolveShortcutBindings({}, true));
});
