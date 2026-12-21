import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveQuickAsksForContext } from '@farmslot/protocol';

import { isFocusInputKey } from '../../utils/keyboard-shortcuts-model.js';
import { resolveShortcutBindings } from '../../utils/keyboard-shortcuts-registry.js';

import {
  buildNativeSessionSteerChips,
  isEditableShortcutTarget,
  isSplitDrawerShortcutKey,
  isWorkspaceBesideChord,
  NATIVE_SESSION_COMPACT_THRESHOLD_PERCENT,
} from './native-session-steer-model.js';

test('isSplitDrawerShortcutKey matches Cmd+Shift+D / Ctrl+Shift+D always and desktop-safe Cmd+D outside editable inputs', () => {
  const buttonTarget = { tagName: 'BUTTON', isContentEditable: false };
  const inputTarget = { tagName: 'INPUT', isContentEditable: false };
  const textareaTarget = { tagName: 'TEXTAREA', isContentEditable: false };
  const contentEditableTarget = { tagName: 'DIV', isContentEditable: true };
  const editorDescendant = {
    tagName: 'SPAN',
    closest: (selector: string) => (selector.includes('.cm-editor') ? {} : null),
  };

  // Cmd+Shift+D / Ctrl+Shift+D work everywhere, including inside inputs/editors.
  assert.equal(isSplitDrawerShortcutKey({ key: 'd', metaKey: true, shiftKey: true }, true), true);
  assert.equal(
    isSplitDrawerShortcutKey(
      { key: 'd', metaKey: true, shiftKey: true, target: textareaTarget },
      true,
    ),
    true,
  );
  assert.equal(isSplitDrawerShortcutKey({ key: 'D', ctrlKey: true, shiftKey: true }, false), true);

  // Desktop-safe Cmd+D works on a Mac when focus is outside editable controls.
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'd', metaKey: true, target: buttonTarget }, true),
    true,
  );
  assert.equal(isSplitDrawerShortcutKey({ key: 'D', metaKey: true }, true), true);
  // Off a Mac there is no alias: Ctrl+D and the Windows key stay the browser's.
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'd', ctrlKey: true, target: buttonTarget }, false),
    false,
  );
  // A rebound chord works inside text fields; the alias still does not.
  const rebound = resolveShortcutBindings({ 'sessions.workspaceBeside': 'Mod+E' }, true);
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'e', metaKey: true, target: textareaTarget }, true, rebound),
    true,
  );
  assert.equal(isWorkspaceBesideChord({ key: 'd', metaKey: true }, true, rebound), false);
  // An Option chord types text in a field, so there it never toggles the Workspace.
  const option = resolveShortcutBindings({ 'sessions.workspaceBeside': 'Alt+A' }, true);
  const typed = { key: 'å', code: 'KeyA', altKey: true };
  assert.equal(isSplitDrawerShortcutKey({ ...typed, target: textareaTarget }, true, option), false);
  assert.equal(isSplitDrawerShortcutKey({ ...typed, target: buttonTarget }, true, option), true);

  // Cmd+D stays hands-off inside editable inputs, textareas, contenteditable, and code editors.
  for (const target of [inputTarget, textareaTarget, contentEditableTarget, editorDescendant])
    assert.equal(isSplitDrawerShortcutKey({ key: 'd', metaKey: true, target }, true), false);
  assert.equal(isSplitDrawerShortcutKey({ key: 'd', metaKey: true, target: inputTarget }), false);
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'd', metaKey: true, target: textareaTarget }),
    false,
  );
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'd', metaKey: true, target: contentEditableTarget }),
    false,
  );
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'd', metaKey: true, target: editorDescendant }),
    false,
  );
  assert.equal(
    isSplitDrawerShortcutKey({
      key: 'd',
      metaKey: true,
      composedPath: () => [textareaTarget as unknown as EventTarget],
    }),
    false,
  );
  assert.equal(isEditableShortcutTarget({ target: textareaTarget }), true);
  assert.equal(isEditableShortcutTarget({ target: buttonTarget }), false);

  // Ctrl+D (without shift), Alt+Cmd+Shift+D, Shift+D, and other keys do not match.
  assert.equal(isSplitDrawerShortcutKey({ key: 'd', ctrlKey: true, target: buttonTarget }), false);
  assert.equal(isSplitDrawerShortcutKey({ key: 'd', shiftKey: true }), false);
  assert.equal(
    isSplitDrawerShortcutKey({ key: 'd', metaKey: true, shiftKey: true, altKey: true }),
    false,
  );
  assert.equal(isSplitDrawerShortcutKey({ key: 'k', metaKey: true, shiftKey: true }), false);
  // Cmd+Shift+L belongs to the message box and terminal shortcuts, and the drawer leaves it alone.
  const inputToggle = { key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
  assert.equal(isSplitDrawerShortcutKey(inputToggle), false);
  assert.equal(isFocusInputKey(inputToggle, true), true);
  assert.equal(isFocusInputKey({ ...inputToggle, key: 'd' }, true), false);
});

test('buildNativeSessionSteerChips hides when disabled, typing, or recording voice', () => {
  assert.deepEqual(
    buildNativeSessionSteerChips({
      busy: false,
      hasDraft: true,
      contextFillPercent: 88,
      disabled: false,
    }),
    [],
  );
  assert.deepEqual(
    buildNativeSessionSteerChips({
      busy: true,
      hasDraft: false,
      contextFillPercent: 88,
      disabled: true,
    }),
    [],
  );
  assert.deepEqual(
    buildNativeSessionSteerChips({
      busy: false,
      hasDraft: false,
      contextFillPercent: null,
      disabled: false,
      voiceActive: true,
    }),
    [],
  );
});

test('buildNativeSessionSteerChips returns busy chips and adds Compact at >= 75%', () => {
  const busyLow = buildNativeSessionSteerChips({
    busy: true,
    hasDraft: false,
    contextFillPercent: NATIVE_SESSION_COMPACT_THRESHOLD_PERCENT - 1,
    disabled: false,
  });
  assert.deepEqual(
    busyLow.map((c) => c.label),
    ['Status?', 'Steer…'],
  );
  assert.equal(busyLow[1]?.prompt, 'Quick steer: ');
  assert.equal(busyLow[1]?.tone, 'accent');

  const busyHigh = buildNativeSessionSteerChips({
    busy: true,
    hasDraft: false,
    contextFillPercent: NATIVE_SESSION_COMPACT_THRESHOLD_PERCENT,
    disabled: false,
  });
  assert.deepEqual(
    busyHigh.map((c) => ({ label: c.label, tone: c.tone })),
    [
      { label: 'Status?', tone: 'default' },
      { label: 'Steer…', tone: 'accent' },
      { label: 'Compact', tone: 'warn' },
    ],
  );
  assert.equal(busyHigh[2]?.prompt, '/compact ');
});

test('buildNativeSessionSteerChips returns idle chips and prepends Compact at >= 75%', () => {
  const idleLow = buildNativeSessionSteerChips({
    busy: false,
    hasDraft: false,
    contextFillPercent: 40,
    disabled: false,
  });
  assert.deepEqual(
    idleLow.map((c) => c.label),
    ['Summarize diff', 'Run checks'],
  );

  const idleHigh = buildNativeSessionSteerChips({
    busy: false,
    hasDraft: false,
    contextFillPercent: 92,
    disabled: false,
  });
  assert.deepEqual(
    idleHigh.map((c) => c.label),
    ['Compact', 'Summarize diff', 'Run checks'],
  );
  assert.equal(idleHigh[0]?.tone, 'warn');
});

test('buildNativeSessionSteerChips integrates resolved Quick Asks with Compact when provided', () => {
  const sessionAsks = resolveQuickAsksForContext('session');
  const chips = buildNativeSessionSteerChips({
    busy: false,
    hasDraft: false,
    contextFillPercent: 80,
    disabled: false,
    quickAsks: sessionAsks,
  });
  assert.equal(chips[0]?.id, 'compact');
  assert.equal(chips[0]?.submit, undefined);
  assert.equal(chips[1]?.id, sessionAsks[0]?.id);
  assert.equal(chips[1]?.submit, true);
  assert.equal(chips[1]?.quickAsk, true);
  assert.equal(chips.length, sessionAsks.length + 1);
});
