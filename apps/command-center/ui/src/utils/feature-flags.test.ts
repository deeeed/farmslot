import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import {
  ALPHA_FEATURES_CHANGED,
  ALPHA_FEATURES_STORAGE_KEY,
  getAlphaFeaturesEnabled,
  setAlphaFeaturesEnabled,
} from './alpha-features.js';
import {
  FEATURE_FLAGS_CHANGED,
  FEATURE_FLAGS_STORAGE_KEY,
  getFeatureFlagOverrides,
  getFeatureFlags,
  getRemoteFeatureFlagOverrides,
  isFeatureEnabled,
  resetFeatureFlagOverrides,
  setFeatureFlagOverride,
  setRemoteFeatureFlagOverrides,
} from './feature-flags.js';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) ?? null) : null;
  }

  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

const originalLocalStorage = globalThis.localStorage;
const originalWindow = globalThis.window;
const originalCustomEvent = globalThis.CustomEvent;

let dispatchedEvents: Array<{ type: string; detail: unknown }> = [];

beforeEach(() => {
  dispatchedEvents = [];
  Object.defineProperty(globalThis, 'localStorage', {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: {
      dispatchEvent: (event: { type: string; detail?: unknown }) => {
        dispatchedEvents.push({ type: event.type, detail: event.detail });
        return true;
      },
    },
    configurable: true,
    writable: true,
  });
  if (typeof globalThis.CustomEvent === 'undefined') {
    Object.defineProperty(globalThis, 'CustomEvent', {
      value: class FakeCustomEvent<T = unknown> {
        readonly type: string;
        readonly detail: T | undefined;
        constructor(type: string, init?: { detail?: T }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      configurable: true,
      writable: true,
    });
  }
  setRemoteFeatureFlagOverrides({});
  dispatchedEvents = [];
});

afterEach(() => {
  setRemoteFeatureFlagOverrides({});
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: originalWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'CustomEvent', {
    value: originalCustomEvent,
    configurable: true,
    writable: true,
  });
});

test('persists local overrides under farmslot.featureFlags.v1 and enforces dependencies', () => {
  assert.deepEqual(getFeatureFlags(), {
    copilot: true,
    copilotOverlay: true,
    devices: true,
    drops: true,
    alphaFeatures: false,
  });

  const updated = setFeatureFlagOverride('copilot', false);
  assert.equal(updated.copilot, false);
  assert.equal(updated.copilotOverlay, false);
  assert.equal(isFeatureEnabled('copilotOverlay'), false);
  assert.equal(localStorage.getItem(FEATURE_FLAGS_STORAGE_KEY), JSON.stringify({ copilot: false }));
  assert.deepEqual(
    dispatchedEvents.map((e) => e.type),
    [FEATURE_FLAGS_CHANGED, ALPHA_FEATURES_CHANGED],
  );
});

test('migrates legacy farmslot:alpha-features and keeps alpha-features helpers synced', () => {
  localStorage.setItem(ALPHA_FEATURES_STORAGE_KEY, 'true');
  assert.equal(getFeatureFlagOverrides().alphaFeatures, true);
  assert.equal(getAlphaFeaturesEnabled(), true);
  assert.equal(isFeatureEnabled('alphaFeatures'), true);

  setAlphaFeaturesEnabled(false);
  assert.equal(getAlphaFeaturesEnabled(), false);
  assert.equal(localStorage.getItem(ALPHA_FEATURES_STORAGE_KEY), 'false');
  assert.deepEqual(getFeatureFlagOverrides(), { alphaFeatures: false });
  assert.equal(
    dispatchedEvents.some((e) => e.type === FEATURE_FLAGS_CHANGED),
    true,
  );
  assert.equal(
    dispatchedEvents.some((e) => e.type === ALPHA_FEATURES_CHANGED),
    true,
  );
});

test('supports remote overrides with local override precedence and clean reset', () => {
  setRemoteFeatureFlagOverrides({ devices: false, drops: false, unknown: true });
  assert.deepEqual(getRemoteFeatureFlagOverrides(), { devices: false, drops: false });
  assert.equal(isFeatureEnabled('devices'), false);
  assert.equal(isFeatureEnabled('drops'), false);

  // Local override beats remote override
  setFeatureFlagOverride('devices', true);
  assert.equal(isFeatureEnabled('devices'), true);
  assert.equal(isFeatureEnabled('drops'), false);

  // Reset clears local overrides while retaining active remote overrides
  const afterReset = resetFeatureFlagOverrides();
  assert.deepEqual(getFeatureFlagOverrides(), {});
  assert.equal(localStorage.getItem(FEATURE_FLAGS_STORAGE_KEY), null);
  assert.equal(localStorage.getItem(ALPHA_FEATURES_STORAGE_KEY), null);
  assert.equal(afterReset.devices, false);
  assert.equal(afterReset.drops, false);
});

test('handles malformed JSON in localStorage gracefully without throwing', () => {
  localStorage.setItem(FEATURE_FLAGS_STORAGE_KEY, '{not-json');
  const originalWarn = console.warn;
  let warned = false;
  console.warn = () => {
    warned = true;
  };
  try {
    assert.deepEqual(getFeatureFlagOverrides(), {});
    assert.equal(warned, true);
  } finally {
    console.warn = originalWarn;
  }
});
