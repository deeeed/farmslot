import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHAT_WORKSPACE_SPLIT_KEY,
  clampChatWorkspaceSplitRatio,
  clampNativeWorkspaceNavWidth,
  clampReviewNavWidth,
  DEFAULT_CHAT_WORKSPACE_SPLIT,
  DISPATCH_ADVANCED_OPEN_PREF_KEY,
  EDITOR_PREF_KEY,
  MAX_CHAT_WORKSPACE_SPLIT,
  MIN_CHAT_WORKSPACE_SPLIT,
  NATIVE_WORKSPACE_NAV_WIDTH_KEY,
  readChatWorkspaceSplitRatio,
  readDispatchAdvancedOpen,
  readNativeWorkspaceNavWidth,
  readPreferredEditor,
  readReviewNavWidth,
  readSessionsWorkbenchEnabled,
  readUiDensityPreferences,
  resolveUiDensityPreferences,
  REVIEW_NAV_WIDTH_KEY,
  SESSIONS_WORKBENCH_PREF_KEY,
  UI_DENSITY_PREF_KEY,
  writeChatWorkspaceSplitRatio,
  writeDispatchAdvancedOpen,
  writeNativeWorkspaceNavWidth,
  writePreferredEditor,
  writeReviewNavWidth,
  writeSessionsWorkbenchEnabled,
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

test('Sessions Workbench is on until the classic view is chosen, and can be turned back on', () => {
  withMemoryStorage((store) => {
    assert.equal(readSessionsWorkbenchEnabled(), true);
    assert.equal(store.has(SESSIONS_WORKBENCH_PREF_KEY), false, 'reading saves nothing');

    assert.equal(writeSessionsWorkbenchEnabled(false), true);
    assert.equal(store.get(SESSIONS_WORKBENCH_PREF_KEY), 'false');
    assert.equal(readSessionsWorkbenchEnabled(), false);

    assert.equal(writeSessionsWorkbenchEnabled(true), true);
    assert.equal(store.get(SESSIONS_WORKBENCH_PREF_KEY), 'true');
    assert.equal(readSessionsWorkbenchEnabled(), true);
  });
});
