import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litText } from '../../testing/lit-text.js';
import {
  DISPATCH_TRANSPORT_PREF_CHANGED,
  readPreferredDispatchTransport,
  readShowAccountProfiles,
  writePreferredDispatchTransport,
  writeShowAccountProfiles,
} from '../../utils/ui-preferences-storage.js';

let mockOwnerId: string | undefined = 'user-42';
let mockWorkspaceKey: string | undefined = 'ws-main';
const cacheListeners = new Set<() => void>();

mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => mockOwnerId,
    getResourceWorkspaceKey: () => mockWorkspaceKey,
    subscribeResourceCache: (listener: () => void) => {
      cacheListeners.add(listener);
      return () => cacheListeners.delete(listener);
    },
  },
});

const { DispatchPreferencesSection } = await import('./dispatch-preferences-section.js');

function withBrowserStorage(fn: () => void): void {
  const store = new Map<string, string>();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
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
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(cb);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      },
      dispatchEvent: (event: { type: string }) => {
        for (const cb of listeners.get(event.type) ?? []) cb(event);
        return true;
      },
    },
  });
  try {
    fn();
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

test('dispatch-preferences-section persists Default Dispatch Interface and syncs live across events', () => {
  withBrowserStorage(() => {
    mockOwnerId = 'user-42';
    mockWorkspaceKey = 'ws-main';

    const el = new DispatchPreferencesSection();
    el.requestUpdate = () => {};
    Object.defineProperty(el, 'performUpdate', { value: () => {} });
    el.connectedCallback();
    const initial = litText(el.render());
    assert.match(initial, /Default Dispatch Interface/);
    assert.match(
      initial,
      /data-testid=cc-settings-dispatch-transport-native[\s\S]*aria-pressed=true/,
    );
    assert.match(
      initial,
      /data-testid=cc-settings-dispatch-transport-tmux[\s\S]*aria-pressed=false/,
    );

    // Selecting CLI Terminal writes scoped preference and updates rendered state.
    el.selectTransport('tmux');
    assert.equal(readPreferredDispatchTransport('user-42'), 'tmux');
    const afterTmux = litText(el.render());
    assert.match(
      afterTmux,
      /data-testid=cc-settings-dispatch-transport-tmux[\s\S]*aria-pressed=true/,
    );
    assert.match(afterTmux, /Saved for this account on this browser/);

    // External update (e.g. clicking Farmslot Chat on Dispatch) fires event and syncs Settings live.
    writePreferredDispatchTransport('native', 'user-42');
    const afterSync = litText(el.render());
    assert.match(
      afterSync,
      /data-testid=cc-settings-dispatch-transport-native[\s\S]*aria-pressed=true/,
    );

    // Switching authenticated user isolates preference scope.
    mockOwnerId = 'user-99';
    for (const listener of cacheListeners) listener();
    assert.equal(readPreferredDispatchTransport('user-99'), null);
    window.dispatchEvent(new CustomEvent(DISPATCH_TRANSPORT_PREF_CHANGED));
    const otherUser = litText(el.render());
    assert.match(otherUser, /Default \(Farmslot Chat when supported\)/);

    // Pre-login client fallback accurately reports browser scope rather than account scope.
    writePreferredDispatchTransport('tmux');
    const clientFallback = litText(el.render());
    assert.match(clientFallback, /Saved for this browser/);

    el.disconnectedCallback();
  });
});

test('dispatch-preferences-section persists Show multi-account runner profiles toggle and isolates scopes', () => {
  withBrowserStorage(() => {
    mockOwnerId = 'user-42';
    mockWorkspaceKey = 'ws-main';

    const el = new DispatchPreferencesSection();
    el.requestUpdate = () => {};
    Object.defineProperty(el, 'performUpdate', { value: () => {} });
    el.connectedCallback();

    const initial = litText(el.render());
    assert.match(initial, /Show multi-account runner profiles/);
    assert.match(initial, /cc-settings-show-account-profiles/);
    assert.match(initial, /Disabled/);

    el.setShowAccountProfiles(true);
    assert.equal(readShowAccountProfiles('user-42'), true);
    assert.match(litText(el.render()), /Enabled/);

    // External update syncs immediately.
    writeShowAccountProfiles(false, 'user-42');
    assert.match(litText(el.render()), /Disabled/);

    // Switching user isolates the preference scope.
    el.setShowAccountProfiles(true);
    mockOwnerId = 'user-99';
    for (const listener of cacheListeners) listener();
    assert.equal(readShowAccountProfiles('user-99'), false);
    assert.match(litText(el.render()), /Disabled/);

    el.disconnectedCallback();
  });
});
