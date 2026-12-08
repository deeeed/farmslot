import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ACCOUNT_PROFILES_PREF_CHANGED,
  ACCOUNT_PROFILES_PREF_KEY,
  accountProfilesStorageKey,
  clampNativeWorkspaceNavWidth,
  clampReviewNavWidth,
  DISPATCH_ADVANCED_OPEN_PREF_KEY,
  DISPATCH_TRANSPORT_PREF_CHANGED,
  DISPATCH_TRANSPORT_PREF_KEY,
  dispatchTransportStorageKey,
  EDITOR_PREF_KEY,
  NATIVE_WORKSPACE_NAV_WIDTH_KEY,
  readDispatchAdvancedOpen,
  readNativeWorkspaceNavWidth,
  readPreferredDispatchTransport,
  readPreferredEditor,
  readReviewNavWidth,
  readShowAccountProfiles,
  REVIEW_NAV_WIDTH_KEY,
  writeDispatchAdvancedOpen,
  writeNativeWorkspaceNavWidth,
  writePreferredDispatchTransport,
  writePreferredEditor,
  writeReviewNavWidth,
  writeShowAccountProfiles,
} from './ui-preferences-storage.js';

function withMemoryStorage(fn: (store: Map<string, string>) => void): void {
  const store = new Map<string, string>();
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });
  try {
    fn(store);
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}

test('preferred editor persists valid ids and rejects unknown values', () => {
  withMemoryStorage((store) => {
    assert.equal(readPreferredEditor(), null);
    assert.equal(writePreferredEditor('vscode'), true);
    assert.equal(store.get(EDITOR_PREF_KEY), 'vscode');
    assert.equal(readPreferredEditor(), 'vscode');

    store.set(EDITOR_PREF_KEY, 'emacs');
    assert.equal(readPreferredEditor(), null);
  });
});

test('review nav width clamps bounds and persists cleanly', () => {
  assert.equal(clampReviewNavWidth(Number.NaN), 340);
  assert.equal(clampReviewNavWidth(0), 340);
  assert.equal(clampReviewNavWidth(120), 240);
  assert.equal(clampReviewNavWidth(900), 720);
  assert.equal(clampReviewNavWidth(412.6), 413);

  withMemoryStorage((store) => {
    assert.equal(readReviewNavWidth(), 340);
    assert.equal(writeReviewNavWidth(480), true);
    assert.equal(store.get(REVIEW_NAV_WIDTH_KEY), '480');
    assert.equal(readReviewNavWidth(), 480);

    store.set(REVIEW_NAV_WIDTH_KEY, '9999');
    assert.equal(readReviewNavWidth(), 720);
  });
});

test('native workspace nav width clamps bounds and persists cleanly', () => {
  assert.equal(clampNativeWorkspaceNavWidth(Number.NaN), 240);
  assert.equal(clampNativeWorkspaceNavWidth(80), 150);
  assert.equal(clampNativeWorkspaceNavWidth(800), 460);
  withMemoryStorage((store) => {
    assert.equal(readNativeWorkspaceNavWidth(), 240);
    assert.equal(writeNativeWorkspaceNavWidth(310), true);
    assert.equal(store.get(NATIVE_WORKSPACE_NAV_WIDTH_KEY), '310');
    assert.equal(readNativeWorkspaceNavWidth(), 310);
  });
});

test('ui preference storage falls back safely when localStorage throws', () => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    },
  });
  try {
    assert.equal(readPreferredEditor(), null);
    assert.equal(writePreferredEditor('cursor'), false);
    assert.equal(readPreferredDispatchTransport('user-1'), null);
    assert.equal(writePreferredDispatchTransport('native', 'user-1'), false);
    assert.equal(readDispatchAdvancedOpen('user-1'), null);
    assert.equal(writeDispatchAdvancedOpen(true, 'user-1'), false);
    assert.equal(readShowAccountProfiles('user-1'), false);
    assert.equal(writeShowAccountProfiles(true, 'user-1'), false);
    assert.equal(readReviewNavWidth(), 340);
    assert.equal(writeReviewNavWidth(480), false);
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('preferred dispatch transport isolates scoped keys, falls back to client default, and notifies listeners', () => {
  withMemoryStorage((store) => {
    const events: Array<{ type: string; detail: unknown }> = [];
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        dispatchEvent: (event: CustomEvent) => {
          events.push({ type: event.type, detail: event.detail });
          return true;
        },
      },
    });
    try {
      assert.equal(readPreferredDispatchTransport(), null);
      assert.equal(readPreferredDispatchTransport('user-a'), null);

      assert.equal(writePreferredDispatchTransport('tmux'), true);
      assert.equal(store.get(DISPATCH_TRANSPORT_PREF_KEY), 'tmux');
      assert.equal(readPreferredDispatchTransport(), 'tmux');
      // Scoped read falls back to client-level default when user has no scoped value yet.
      assert.equal(readPreferredDispatchTransport('user-a'), 'tmux');

      assert.equal(writePreferredDispatchTransport('native', 'user-a'), true);
      assert.equal(store.get(dispatchTransportStorageKey('user-a')), 'native');
      assert.equal(readPreferredDispatchTransport('user-a'), 'native');
      // Another user still sees client fallback, not user-a's scoped choice.
      assert.equal(readPreferredDispatchTransport('user-b'), 'tmux');

      // Invalid values are ignored safely.
      store.set(dispatchTransportStorageKey('user-a'), 'ssh');
      assert.equal(readPreferredDispatchTransport('user-a'), 'tmux');

      assert.equal(events.length, 2);
      assert.equal(events[0]?.type, DISPATCH_TRANSPORT_PREF_CHANGED);
      assert.deepEqual(events[1]?.detail, { transport: 'native', scopeKey: 'user-a' });
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });
});

test('dispatch advanced drawer preference persists per scope and falls back cleanly', () => {
  withMemoryStorage((store) => {
    assert.equal(readDispatchAdvancedOpen(), null);
    assert.equal(writeDispatchAdvancedOpen(true), true);
    assert.equal(store.get(DISPATCH_ADVANCED_OPEN_PREF_KEY), 'true');
    assert.equal(readDispatchAdvancedOpen(), true);
    assert.equal(readDispatchAdvancedOpen('user-a'), true);

    assert.equal(writeDispatchAdvancedOpen(false, 'user-a'), true);
    assert.equal(readDispatchAdvancedOpen('user-a'), false);
    assert.equal(readDispatchAdvancedOpen('user-b'), true);
  });
});

test('show account profiles preference defaults to false, isolates scopes, falls back to client default, and notifies listeners', () => {
  withMemoryStorage((store) => {
    const events: Array<{ type: string; detail: unknown }> = [];
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        dispatchEvent: (event: CustomEvent) => {
          events.push({ type: event.type, detail: event.detail });
          return true;
        },
      },
    });
    try {
      assert.equal(readShowAccountProfiles(), false);
      assert.equal(readShowAccountProfiles('user-a'), false);

      assert.equal(writeShowAccountProfiles(true), true);
      assert.equal(store.get(ACCOUNT_PROFILES_PREF_KEY), 'true');
      assert.equal(readShowAccountProfiles(), true);
      assert.equal(readShowAccountProfiles('user-a'), true);

      assert.equal(writeShowAccountProfiles(false, 'user-a'), true);
      assert.equal(store.get(accountProfilesStorageKey('user-a')), 'false');
      assert.equal(readShowAccountProfiles('user-a'), false);
      assert.equal(readShowAccountProfiles('user-b'), true);

      // Invalid scoped value falls back cleanly to client setting.
      store.set(accountProfilesStorageKey('user-a'), 'invalid');
      assert.equal(readShowAccountProfiles('user-a'), true);

      assert.equal(events.length, 2);
      assert.equal(events[0]?.type, ACCOUNT_PROFILES_PREF_CHANGED);
      assert.deepEqual(events[0]?.detail, { enabled: true, scopeKey: undefined });
      assert.equal(events[1]?.type, ACCOUNT_PROFILES_PREF_CHANGED);
      assert.deepEqual(events[1]?.detail, { enabled: false, scopeKey: 'user-a' });
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });
});
