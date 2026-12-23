import { strict as assert } from 'node:assert';
import test from 'node:test';

import { resolveShortcutBindings } from '../../utils/keyboard-shortcuts-registry.js';

import {
  slotViewKeyboardAction,
  type SlotViewKeyboardDecisionInput,
} from './slot-view-keyboard-model.js';

const base: SlotViewKeyboardDecisionInput = {
  key: '',
  code: '',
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
};

test('Slot View file sidebar is Cmd+Shift+B, leaving Cmd+B to the app sidebar', () => {
  const mac = (input: Partial<SlotViewKeyboardDecisionInput>) =>
    slotViewKeyboardAction({ ...base, ...input }, true);
  assert.deepEqual(mac({ metaKey: true, shiftKey: true, key: 'B' }), { kind: 'toggle-sidebar' });
  assert.deepEqual(mac({ metaKey: true, key: 'b' }), { kind: 'none' });
  assert.deepEqual(mac({ ctrlKey: true, shiftKey: true, key: 'B' }), { kind: 'none' });
  assert.deepEqual(mac({ metaKey: true, shiftKey: true, key: 'B', inTerminal: true }), {
    kind: 'none',
  });
  assert.deepEqual(
    slotViewKeyboardAction({ ...base, ctrlKey: true, shiftKey: true, key: 'B' }, false),
    { kind: 'toggle-sidebar' },
  );
});

test('slotViewKeyboardAction saves with Cmd+S on a Mac and Ctrl+S elsewhere, never from a terminal', () => {
  assert.deepEqual(slotViewKeyboardAction({ ...base, metaKey: true, key: 's' }, true), {
    kind: 'save-file',
  });
  assert.deepEqual(slotViewKeyboardAction({ ...base, ctrlKey: true, key: 's' }, false), {
    kind: 'save-file',
  });
  assert.deepEqual(
    slotViewKeyboardAction({ ...base, ctrlKey: true, key: 's', inTerminal: true }, false),
    { kind: 'none' },
  );
});

test('Quick Open answers to Cmd+P and Cmd+O everywhere on a Mac, and leaves Ctrl to a shell', () => {
  for (const key of ['p', 'o']) {
    for (const where of [{}, { inEditable: true }, { inTerminal: true }])
      assert.deepEqual(slotViewKeyboardAction({ ...base, ...where, metaKey: true, key }, true), {
        kind: 'find-file',
      });
    assert.deepEqual(slotViewKeyboardAction({ ...base, ctrlKey: true, key }, false), {
      kind: 'find-file',
    });
    for (const mac of [true, false])
      assert.deepEqual(
        slotViewKeyboardAction({ ...base, inTerminal: true, ctrlKey: true, key }, mac),
        { kind: 'none' },
      );
  }
});

test('slotViewKeyboardAction follows a rebound file sidebar', () => {
  const bindings = resolveShortcutBindings({ 'slot.fileSidebar': 'Mod+Alt+E' }, true);
  const press = (input: Partial<SlotViewKeyboardDecisionInput>) =>
    slotViewKeyboardAction({ ...base, ...input }, true, bindings);
  assert.deepEqual(press({ metaKey: true, altKey: true, key: '´', code: 'KeyE' }), {
    kind: 'toggle-sidebar',
  });
  assert.deepEqual(press({ metaKey: true, shiftKey: true, key: 'B' }), { kind: 'none' });
});

test('slotViewKeyboardAction keeps resource panel shortcut out of editable contexts', () => {
  assert.deepEqual(
    slotViewKeyboardAction({ ...base, metaKey: true, shiftKey: true, key: 'S' }, true),
    { kind: 'toggle-resource-panel' },
  );
  assert.deepEqual(
    slotViewKeyboardAction(
      { ...base, metaKey: true, shiftKey: true, key: 'S', inEditable: true },
      true,
    ),
    { kind: 'none' },
  );
});

test('slotViewKeyboardAction gates relative slot switching like the component did', () => {
  assert.deepEqual(slotViewKeyboardAction({ ...base, altKey: true, code: 'BracketLeft' }), {
    kind: 'switch-relative-slot',
    direction: -1,
  });
  assert.deepEqual(slotViewKeyboardAction({ ...base, altKey: true, code: 'BracketRight' }), {
    kind: 'switch-relative-slot',
    direction: 1,
  });
  assert.deepEqual(
    slotViewKeyboardAction({ ...base, altKey: true, code: 'BracketRight', modalOpen: true }),
    { kind: 'none' },
  );
  assert.deepEqual(
    slotViewKeyboardAction({ ...base, altKey: true, code: 'BracketRight', slotSwitcherCount: 1 }),
    { kind: 'none' },
  );
});

test('slotViewKeyboardAction closes new file prompt on escape', () => {
  assert.deepEqual(slotViewKeyboardAction({ ...base, key: 'Escape', newFilePrompt: true }), {
    kind: 'close-new-file-prompt',
  });
});
