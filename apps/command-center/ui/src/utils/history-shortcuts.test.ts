import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createHistoryShortcutHandler,
  type HistoryShortcutEventLike,
  installHistoryShortcuts,
  isEditableHistoryTarget,
  resolveHistoryShortcutDirection,
} from './history-shortcuts.js';
import { resolveShortcutBindings } from './keyboard-shortcuts-registry.js';

function createKeyEvent(
  overrides: Partial<HistoryShortcutEventLike> = {},
): HistoryShortcutEventLike & { prevented: boolean } {
  const event: HistoryShortcutEventLike & { prevented: boolean } = {
    key: '',
    code: '',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    repeat: false,
    target: { tagName: 'DIV' },
    preventDefault() {
      event.prevented = true;
    },
    prevented: false,
    ...overrides,
  };
  return event;
}

function createHistoryRecorder() {
  const calls: Array<'back' | 'forward'> = [];
  return {
    calls,
    history: {
      back: () => {
        calls.push('back');
      },
      forward: () => {
        calls.push('forward');
      },
    },
  };
}

test('Meta+[ and Meta+] trigger history back/forward and preventDefault on a Mac', () => {
  const { calls, history } = createHistoryRecorder();
  const handle = createHistoryShortcutHandler(history, undefined, true);

  const backByKey = createKeyEvent({ metaKey: true, key: '[', code: 'BracketLeft' });
  assert.equal(handle(backByKey), true);
  assert.equal(backByKey.prevented, true);

  const forwardByKey = createKeyEvent({ metaKey: true, key: ']', code: 'BracketRight' });
  assert.equal(handle(forwardByKey), true);
  assert.equal(forwardByKey.prevented, true);

  // Supports non-US keyboard layouts where code matches even if key differs.
  const backByCode = createKeyEvent({ metaKey: true, key: '^', code: 'BracketLeft' });
  assert.equal(handle(backByCode), true);
  assert.equal(backByCode.prevented, true);

  // Meta+[ / Meta+] work even when focus is inside an input or textarea.
  const forwardInInput = createKeyEvent({
    metaKey: true,
    key: ']',
    code: 'BracketRight',
    target: { tagName: 'TEXTAREA' },
  });
  assert.equal(handle(forwardInInput), true);
  assert.equal(forwardInInput.prevented, true);

  assert.deepEqual(calls, ['back', 'forward', 'back', 'forward']);
});

test('does not trigger on Cmd+Z, Alt+[/], Ctrl+[/], Meta+Shift+[, repeat, or defaultPrevented on a Mac', () => {
  const { calls, history } = createHistoryRecorder();
  const handle = createHistoryShortcutHandler(history, undefined, true);

  const ignored = [
    createKeyEvent({ metaKey: true, key: 'z', code: 'KeyZ' }),
    createKeyEvent({ altKey: true, key: '[', code: 'BracketLeft' }),
    createKeyEvent({ altKey: true, key: ']', code: 'BracketRight' }),
    createKeyEvent({ ctrlKey: true, key: '[', code: 'BracketLeft' }),
    createKeyEvent({ ctrlKey: true, key: ']', code: 'BracketRight' }),
    createKeyEvent({ metaKey: true, shiftKey: true, key: '[', code: 'BracketLeft' }),
    createKeyEvent({ metaKey: true, altKey: true, key: '[', code: 'BracketLeft' }),
    createKeyEvent({ metaKey: true, ctrlKey: true, key: '[', code: 'BracketLeft' }),
    createKeyEvent({ metaKey: true, key: '[', code: 'BracketLeft', repeat: true }),
    createKeyEvent({ metaKey: true, key: '[', code: 'BracketLeft', defaultPrevented: true }),
    createKeyEvent({ key: '[', code: 'BracketLeft' }),
  ];

  for (const event of ignored) {
    assert.equal(handle(event), false);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(calls, []);
});

test('Alt+ArrowLeft and Alt+ArrowRight navigate outside editable targets', () => {
  const { calls, history } = createHistoryRecorder();
  const handle = createHistoryShortcutHandler(history);

  const left = createKeyEvent({ altKey: true, key: 'ArrowLeft', code: 'ArrowLeft' });
  const right = createKeyEvent({ altKey: true, key: 'ArrowRight', code: 'ArrowRight' });
  assert.equal(handle(left), true);
  assert.equal(left.prevented, true);
  assert.equal(handle(right), true);
  assert.equal(right.prevented, true);

  // Extra modifiers block Alt+Arrow navigation.
  const shifted = createKeyEvent({
    altKey: true,
    shiftKey: true,
    key: 'ArrowLeft',
    code: 'ArrowLeft',
  });
  assert.equal(handle(shifted), false);
  assert.equal(shifted.prevented, false);

  assert.deepEqual(calls, ['back', 'forward']);
});

test('Alt+ArrowLeft/Right skip inside INPUT, TEXTAREA, SELECT, contentEditable, ARIA inputs, editors, .xterm, and shadow DOM inputs', () => {
  const editableTargets: Array<Pick<HistoryShortcutEventLike, 'target' | 'composedPath'>> = [
    { target: { tagName: 'INPUT' } },
    { target: { tagName: 'textarea' } },
    { target: { tagName: 'SELECT' } },
    { target: { tagName: 'DIV', isContentEditable: true } },
    {
      target: {
        tagName: 'DIV',
        getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
      },
    },
    {
      target: {
        tagName: 'DIV',
        getAttribute: (name: string) => (name === 'contenteditable' ? '' : null),
      },
    },
    {
      target: {
        tagName: 'DIV',
        getAttribute: (name: string) => (name === 'role' ? 'combobox' : null),
      },
    },
    {
      target: {
        tagName: 'DIV',
        getAttribute: (name: string) => (name === 'role' ? 'textbox' : null),
      },
    },
    {
      target: {
        tagName: 'DIV',
        closest: (selector: string) => (selector.includes('.monaco-editor') ? {} : null),
      },
    },
    { target: { tagName: 'DIV', classList: { contains: (cls: string) => cls === 'xterm' } } },
    {
      target: {
        tagName: 'SPAN',
        closest: (selector: string) => (selector.includes('.xterm') ? {} : null),
      },
    },
    {
      target: { tagName: 'NATIVE-SESSION-VIEW' },
      composedPath: () => [{ tagName: 'TEXTAREA' }, { tagName: 'NATIVE-SESSION-VIEW' }],
    },
  ];

  for (const targetInfo of editableTargets) {
    assert.equal(isEditableHistoryTarget(targetInfo), true);
    assert.equal(
      resolveHistoryShortcutDirection(
        createKeyEvent({ altKey: true, key: 'ArrowLeft', code: 'ArrowLeft', ...targetInfo }),
      ),
      null,
    );
    assert.equal(
      resolveHistoryShortcutDirection(
        createKeyEvent({ altKey: true, key: 'ArrowRight', code: 'ArrowRight', ...targetInfo }),
      ),
      null,
    );
  }
});

test('installHistoryShortcuts goes back on Cmd+[ and Alt+Left, once each, until it is removed', () => {
  const listeners: Array<(event: HistoryShortcutEventLike) => void> = [];
  const target = {
    addEventListener: (_type: 'keydown', listener: (event: HistoryShortcutEventLike) => void) => {
      listeners.push(listener);
    },
    removeEventListener: (
      _type: 'keydown',
      listener: (event: HistoryShortcutEventLike) => void,
    ) => {
      const idx = listeners.indexOf(listener);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };

  const browserHistory = createHistoryRecorder();
  const cleanupBrowser = installHistoryShortcuts({
    mac: true,
    target,
    history: browserHistory.history,
  });
  assert.equal(listeners.length, 1);

  const fakeEvent = createKeyEvent({ metaKey: true, key: '[', code: 'BracketLeft' });
  const dispatch = listeners[0];
  assert.ok(dispatch);
  dispatch(fakeEvent);
  assert.equal(fakeEvent.prevented, true);
  // Prevented, so the desktop app's History menu does not also go back.
  dispatch(fakeEvent.prevented ? { ...fakeEvent, defaultPrevented: true } : fakeEvent);
  dispatch(createKeyEvent({ altKey: true, key: 'ArrowLeft', code: 'ArrowLeft' }));
  assert.deepEqual(browserHistory.calls, ['back', 'back']);

  cleanupBrowser();
  assert.equal(listeners.length, 0);
});

test('brackets follow the keyboard layout: as typed, else by their place', () => {
  const back = (key: string, code: string) =>
    resolveHistoryShortcutDirection(createKeyEvent({ metaKey: true, key, code }), true);
  // French, German and US: the key right of P, whatever it types.
  for (const key of ['^', 'ü', '[']) assert.equal(back(key, 'BracketLeft'), 'back');
  // Dvorak types the brackets on the US minus and equal keys, and a slash right of P.
  assert.equal(back('[', 'Minus'), 'back');
  assert.equal(back(']', 'Equal'), 'forward');
  assert.equal(back('/', 'BracketLeft'), null);
});

test('a terminal off a Mac keeps Ctrl+[, and a rebound Back replaces its defaults', () => {
  const xterm = {
    tagName: 'TEXTAREA',
    classList: { contains: (token: string) => token === 'xterm' },
  };
  const ctrl = createKeyEvent({ ctrlKey: true, key: '[', code: 'BracketLeft' });
  assert.equal(resolveHistoryShortcutDirection(ctrl, false), 'back');
  assert.equal(resolveHistoryShortcutDirection({ ...ctrl, target: xterm }, false), null);
  const meta = createKeyEvent({ metaKey: true, key: '[', code: 'BracketLeft', target: xterm });
  assert.equal(resolveHistoryShortcutDirection(meta, true), 'back');

  const bindings = resolveShortcutBindings({ 'nav.back': 'Mod+Alt+Left' }, true);
  const { calls, history } = createHistoryRecorder();
  const handle = createHistoryShortcutHandler(history, () => bindings, true);
  assert.equal(handle(createKeyEvent({ metaKey: true, key: '[', code: 'BracketLeft' })), false);
  assert.equal(
    handle(createKeyEvent({ metaKey: true, altKey: true, key: 'ArrowLeft', code: 'ArrowLeft' })),
    true,
  );
  assert.deepEqual(calls, ['back']);
});

test('a native KeyboardEvent, whose fields live on its prototype, still goes back', () => {
  class NativeLikeEvent {
    get key() {
      return '[';
    }
    get code() {
      return 'BracketLeft';
    }
    get metaKey() {
      return true;
    }
    get ctrlKey() {
      return false;
    }
    get altKey() {
      return false;
    }
    get shiftKey() {
      return false;
    }
    get defaultPrevented() {
      return false;
    }
    get repeat() {
      return false;
    }
    get target() {
      return { tagName: 'DIV' };
    }
    preventDefault() {}
  }
  assert.equal(resolveHistoryShortcutDirection(new NativeLikeEvent(), true), 'back');
});
