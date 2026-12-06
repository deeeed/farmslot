import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampReviewNavWidth,
  EDITOR_PREF_KEY,
  readPreferredEditor,
  readReviewNavWidth,
  REVIEW_NAV_WIDTH_KEY,
  writePreferredEditor,
  writeReviewNavWidth,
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
    assert.equal(readReviewNavWidth(), 340);
    assert.equal(writeReviewNavWidth(480), false);
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
