import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
} from '../gateway-url.js';

import {
  readDismissedUpdateSha,
  readStoredGatewayConnectionHints,
  readWhatsNewSeenVersion,
  storeOnboardingGatewayUrl,
  UPDATE_DISMISS_KEY,
  WHATS_NEW_SEEN_VERSION_KEY,
  writeDismissedUpdateSha,
  writeWhatsNewSeenVersion,
} from './app-shell-storage.js';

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

test('app-shell-storage persists dismissed update SHA and whats-new version safely', () => {
  withMemoryStorage((store) => {
    assert.equal(readDismissedUpdateSha(), null);
    assert.equal(readWhatsNewSeenVersion(), null);

    writeDismissedUpdateSha('abc1234');
    writeWhatsNewSeenVersion('0.37.0');

    assert.equal(store.get(UPDATE_DISMISS_KEY), 'abc1234');
    assert.equal(store.get(WHATS_NEW_SEEN_VERSION_KEY), '0.37.0');
    assert.equal(readDismissedUpdateSha(), 'abc1234');
    assert.equal(readWhatsNewSeenVersion(), '0.37.0');
  });
});

test('app-shell-storage stores and reads onboarding gateway connection hints', () => {
  withMemoryStorage((store) => {
    assert.equal(storeOnboardingGatewayUrl('ws://localhost:7777'), true);
    assert.equal(store.get(GATEWAY_URL_STORAGE_KEY), 'ws://localhost:7777');
    assert.equal(
      store.get(GATEWAY_CANDIDATES_STORAGE_KEY),
      JSON.stringify(['ws://localhost:7777']),
    );
    assert.equal(store.get(GATEWAY_SOURCE_STORAGE_KEY), 'stored');

    assert.deepEqual(readStoredGatewayConnectionHints(), {
      url: 'ws://localhost:7777',
      candidates: JSON.stringify(['ws://localhost:7777']),
      source: 'stored',
    });
  });
});

test('app-shell-storage returns false when storage throws on onboarding save', () => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    },
  });
  try {
    assert.equal(storeOnboardingGatewayUrl('ws://localhost:7777'), false);
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
