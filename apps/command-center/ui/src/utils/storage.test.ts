import assert from 'node:assert/strict';
import test from 'node:test';

import {
  browserLocalStorage,
  getBrowserLocalStorage,
  safeLsGet,
  safeLsRemove,
  safeLsSet,
} from './storage.js';

function withLocalStorageDescriptor(
  descriptor: PropertyDescriptor | undefined,
  fn: () => void,
): void {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  if (descriptor) {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, ...descriptor });
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage');
  }
  try {
    fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}

function makeMemoryStorage(store = new Map<string, string>()) {
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

test('safeLs helpers and browserLocalStorage read, write, and remove when storage is available', () => {
  const store = new Map<string, string>();
  const storage = makeMemoryStorage(store);
  withLocalStorageDescriptor({ value: storage }, () => {
    assert.equal(getBrowserLocalStorage(), storage);
    assert.equal(safeLsGet('k'), null);
    assert.equal(safeLsSet('k', 'v1'), true);
    assert.equal(safeLsGet('k'), 'v1');
    assert.equal(browserLocalStorage.getItem('k'), 'v1');

    browserLocalStorage.setItem('k', 'v2');
    assert.equal(store.get('k'), 'v2');
    assert.equal(safeLsRemove('k'), true);
    assert.equal(browserLocalStorage.getItem('k'), null);

    browserLocalStorage.setItem('k2', 'v3');
    browserLocalStorage.removeItem('k2');
    assert.equal(store.has('k2'), false);
  });
});

test('storage helpers degrade gracefully when localStorage is undefined', () => {
  withLocalStorageDescriptor(undefined, () => {
    assert.equal(getBrowserLocalStorage(), null);
    assert.equal(safeLsGet('k'), null);
    assert.equal(safeLsSet('k', 'v'), false);
    assert.equal(safeLsRemove('k'), false);
    assert.throws(() => browserLocalStorage.getItem('k'), /unavailable/);
    assert.throws(() => browserLocalStorage.setItem('k', 'v'), /unavailable/);
    assert.throws(() => browserLocalStorage.removeItem('k'), /unavailable/);
  });
});

test('safeLs helpers catch storage method throws while browserLocalStorage propagates them', () => {
  const broken = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  withLocalStorageDescriptor({ value: broken }, () => {
    assert.equal(safeLsGet('k'), null);
    assert.equal(safeLsSet('k', 'v'), false);
    assert.equal(safeLsRemove('k'), false);
    assert.throws(() => browserLocalStorage.getItem('k'), /SecurityError/);
    assert.throws(() => browserLocalStorage.setItem('k', 'v'), /QuotaExceededError/);
    assert.throws(() => browserLocalStorage.removeItem('k'), /SecurityError/);
  });
});

test('getBrowserLocalStorage returns null when accessing the global getter throws', () => {
  withLocalStorageDescriptor(
    {
      get() {
        throw new Error('SandboxedSecurityError');
      },
    },
    () => {
      assert.equal(getBrowserLocalStorage(), null);
      assert.equal(safeLsGet('k'), null);
      assert.equal(safeLsSet('k', 'v'), false);
      assert.equal(safeLsRemove('k'), false);
    },
  );
});
