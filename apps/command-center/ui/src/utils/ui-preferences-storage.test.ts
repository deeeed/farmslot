import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ACCOUNT_PROFILES_PREF_CHANGED,
  ACCOUNT_PROFILES_PREF_KEY,
  accountProfilesStorageKey,
  CHAT_WORKSPACE_SPLIT_KEY,
  clampChatWorkspaceSplitRatio,
  clampNativeWorkspaceNavWidth,
  clampReviewNavWidth,
  COMPOSER_PREF_KEY,
  DEFAULT_CHAT_WORKSPACE_SPLIT,
  DISPATCH_ADVANCED_OPEN_PREF_KEY,
  EDITOR_PREF_KEY,
  MAX_CHAT_WORKSPACE_SPLIT,
  MIN_CHAT_WORKSPACE_SPLIT,
  NATIVE_WORKSPACE_NAV_WIDTH_KEY,
  readChatWorkspaceSplitRatio,
  readComposerPreferences,
  readDispatchAdvancedOpen,
  readNativeWorkspaceNavWidth,
  readPreferredEditor,
  readReviewNavWidth,
  readShowAccountProfiles,
  readUiDensityPreferences,
  resolveUiDensityPreferences,
  REVIEW_NAV_WIDTH_KEY,
  UI_DENSITY_PREF_KEY,
  writeChatWorkspaceSplitRatio,
  writeDispatchAdvancedOpen,
  writeNativeWorkspaceNavWidth,
  writePreferredEditor,
  writeReviewNavWidth,
  writeShowAccountProfiles,
  writeUiDensityPreset,
  writeUiToolbarControl,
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

test('composer delivery defaults to queue and keeps an explicitly saved steer', () => {
  withMemoryStorage((store) => {
    assert.equal(readComposerPreferences().delivery, 'queue');
    assert.equal(readComposerPreferences('user-1').delivery, 'queue');
    assert.equal(store.size, 0, 'reading the default saves nothing');

    store.set(`${COMPOSER_PREF_KEY}:delivery`, 'steer');
    store.set(`${COMPOSER_PREF_KEY}:delivery:user-1`, 'steer');
    assert.equal(readComposerPreferences().delivery, 'steer');
    assert.equal(readComposerPreferences('user-1').delivery, 'steer');
    assert.equal(readComposerPreferences('user-2').delivery, 'queue');

    store.set(`${COMPOSER_PREF_KEY}:delivery`, 'queue');
    assert.equal(readComposerPreferences().delivery, 'queue');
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

test('chat / workspace split ratio clamps, persists per principal scope, and defaults to 50/50', () => {
  withMemoryStorage((store) => {
    assert.equal(readChatWorkspaceSplitRatio('principal-a'), DEFAULT_CHAT_WORKSPACE_SPLIT);
    assert.equal(clampChatWorkspaceSplitRatio(0.1), MIN_CHAT_WORKSPACE_SPLIT);
    assert.equal(clampChatWorkspaceSplitRatio(0.95), MAX_CHAT_WORKSPACE_SPLIT);
    assert.equal(clampChatWorkspaceSplitRatio(Number.NaN), DEFAULT_CHAT_WORKSPACE_SPLIT);
    assert.equal(clampChatWorkspaceSplitRatio(0.6234), 0.623);

    assert.equal(writeChatWorkspaceSplitRatio(0.9, 'principal-a'), true);
    assert.equal(store.get(`${CHAT_WORKSPACE_SPLIT_KEY}:principal-a`), '0.75');
    assert.equal(readChatWorkspaceSplitRatio('principal-a'), 0.75);
    assert.equal(readChatWorkspaceSplitRatio('principal-b'), DEFAULT_CHAT_WORKSPACE_SPLIT);

    store.set(`${CHAT_WORKSPACE_SPLIT_KEY}:principal-b`, 'garbage');
    assert.equal(readChatWorkspaceSplitRatio('principal-b'), DEFAULT_CHAT_WORKSPACE_SPLIT);
  });
});

test('UI density presets resolve toolbar visibility and fall back to Standard on bad data', () => {
  assert.equal(resolveUiDensityPreferences(null).preset, 'standard');
  assert.equal(resolveUiDensityPreferences('{nope').preset, 'standard');
  assert.equal(resolveUiDensityPreferences('{"preset":"huge"}').preset, 'standard');
  const standard = resolveUiDensityPreferences(null).controls;
  assert.equal(standard.workspace, true);
  assert.equal(standard.sidebarShortcuts, false);
  const minimal = resolveUiDensityPreferences('{"preset":"minimal"}').controls;
  assert.ok(Object.values(minimal).every((enabled) => !enabled));
  const direct = resolveUiDensityPreferences('{"preset":"direct"}').controls;
  assert.ok(Object.values(direct).every(Boolean));
});

test('UI density preset and per-control toggles persist per principal scope', () => {
  withMemoryStorage((store) => {
    assert.equal(writeUiDensityPreset('minimal', 'principal-a'), true);
    assert.equal(readUiDensityPreferences('principal-a').preset, 'minimal');
    assert.equal(
      readUiDensityPreferences('principal-b').preset,
      'standard',
      'scopes stay separate',
    );

    assert.equal(writeUiToolbarControl('workspace', true, 'principal-a'), true);
    const custom = readUiDensityPreferences('principal-a');
    assert.equal(custom.controls.workspace, true);
    assert.equal(custom.controls.contextMeter, false);
    assert.deepEqual(custom.overrides, { workspace: true });

    // Toggling back to the preset's value drops the override instead of storing a no-op.
    writeUiToolbarControl('workspace', false, 'principal-a');
    assert.deepEqual(readUiDensityPreferences('principal-a').overrides, {});

    writeUiToolbarControl('linkedWork', true, 'principal-a');
    writeUiDensityPreset('direct', 'principal-a');
    assert.deepEqual(
      readUiDensityPreferences('principal-a').overrides,
      {},
      'presets reset overrides',
    );
    assert.equal(
      store.get(`${UI_DENSITY_PREF_KEY}:principal-a`),
      JSON.stringify({ preset: 'direct', overrides: {} }),
    );
  });
});
