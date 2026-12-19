import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { defaultQuickAskConfig } from '@farmslot/protocol';

import { bindPersonalOwner } from './personal-storage.js';
import {
  addQuickAsk,
  getQuickAskConfig,
  getQuickAsksForContext,
  getQuickAsksStorageError,
  QUICK_ASKS_CHANGED,
  QUICK_ASKS_STORAGE_KEY,
  removeCustomQuickAsk,
  resetQuickAsks,
  restoreBuiltInQuickAskOverride,
  setQuickAskConfig,
  toggleBuiltInQuickAsk,
  updateQuickAsk,
} from './quick-asks.js';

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
});

afterEach(() => {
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

test('getQuickAskConfig returns defaults and handles malformed JSON gracefully', () => {
  assert.deepEqual(getQuickAskConfig(), defaultQuickAskConfig());
  globalThis.localStorage.setItem(QUICK_ASKS_STORAGE_KEY, '{not valid json');
  assert.deepEqual(getQuickAskConfig(), defaultQuickAskConfig());
});

test('mutators persist config, broadcast QUICK_ASKS_CHANGED, and resolve contextual asks', () => {
  const added = addQuickAsk({
    label: 'Check deploy queue',
    prompt: 'Inspect the deploy queue and call out blockers.',
    contexts: ['copilot', 'terminal'],
  });
  assert.equal(added.customPresets.length, 1);
  assert.ok(globalThis.localStorage.getItem(QUICK_ASKS_STORAGE_KEY));
  assert.equal(dispatchedEvents.at(-1)?.type, QUICK_ASKS_CHANGED);

  const customId = added.customPresets[0]?.id;
  assert.ok(customId);

  const copilotAsks = getQuickAsksForContext('copilot');
  assert.equal(
    copilotAsks.some((item) => item.id === customId),
    true,
  );

  toggleBuiltInQuickAsk('copilot-blocked', true);
  assert.equal(
    getQuickAsksForContext('copilot').some((item) => item.id === 'copilot-blocked'),
    false,
  );

  updateQuickAsk(customId, {
    label: 'Check release train',
    prompt: 'Check release train status.',
    contexts: ['global'],
  });
  assert.equal(
    getQuickAsksForContext('session').some((item) => item.label === 'Check release train'),
    true,
  );

  removeCustomQuickAsk(customId);
  assert.equal(getQuickAskConfig().customPresets.length, 0);

  setQuickAskConfig({
    hiddenBuiltInIds: ['terminal-status'],
    editedBuiltIns: {},
    customPresets: [],
  });
  assert.deepEqual(getQuickAskConfig().hiddenBuiltInIds, ['terminal-status']);

  resetQuickAsks();
  assert.equal(globalThis.localStorage.getItem(QUICK_ASKS_STORAGE_KEY), null);
  assert.deepEqual(getQuickAskConfig(), defaultQuickAskConfig());
  assert.equal(dispatchedEvents.at(-1)?.type, QUICK_ASKS_CHANGED);
});

test('restoreBuiltInQuickAskOverride reverts a single built-in and surfaces storage write errors', () => {
  updateQuickAsk('terminal-status', {
    label: 'Short status',
    prompt: 'One-line status.',
  });
  assert.ok(getQuickAskConfig().editedBuiltIns['terminal-status']);
  restoreBuiltInQuickAskOverride('terminal-status');
  assert.equal(getQuickAskConfig().editedBuiltIns['terminal-status'], undefined);

  const throwingStorage = {
    length: 0,
    clear: () => {},
    getItem: () => null,
    key: () => null,
    removeItem: () => {},
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: throwingStorage,
    configurable: true,
    writable: true,
  });

  addQuickAsk({
    label: 'Blocked write',
    prompt: 'Should surface storage error.',
    contexts: ['copilot'],
  });
  assert.match(getQuickAsksStorageError() ?? '', /Unable to save Quick Asks/);
});

test('a reset by a signed-in identity does not bring back the browser-wide Quick Asks', () => {
  toggleBuiltInQuickAsk('copilot-blocked', true);
  bindPersonalOwner({
    renderMetadata: {
      scope: { gatewayUrl: 'ws://farm/', principalId: 'ada', principalGeneration: 0 },
      authority: { roles: [], workspaceAccess: 'farm' },
    },
  });
  try {
    assert.deepEqual(getQuickAskConfig().hiddenBuiltInIds, ['copilot-blocked']);
    resetQuickAsks();
    assert.deepEqual(getQuickAskConfig(), defaultQuickAskConfig());
    assert.ok(globalThis.localStorage.getItem(QUICK_ASKS_STORAGE_KEY));
  } finally {
    bindPersonalOwner({});
  }
});
