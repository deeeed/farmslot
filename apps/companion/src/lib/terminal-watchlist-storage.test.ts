import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { TmuxWorkerWatchItem } from '@farmslot/protocol';

const storage = new Map<string, string>();
let failNextWrite: Error | null = null;
let failNextRemove: Error | null = null;

mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      if (failNextWrite) {
        const error = failNextWrite;
        failNextWrite = null;
        throw error;
      }
      storage.set(key, value);
    },
    removeItem: async (key: string) => {
      if (failNextRemove) {
        const error = failNextRemove;
        failNextRemove = null;
        throw error;
      }
      storage.delete(key);
    },
  },
});

let watchlistStorage: typeof import('./terminal-watchlist-storage');
test.before(async () => {
  watchlistStorage = await import('./terminal-watchlist-storage');
});

test.beforeEach(() => {
  storage.clear();
  failNextWrite = null;
  failNextRemove = null;
});

const validItem: TmuxWorkerWatchItem = {
  id: 'mac-1:work:0.0',
  nodeId: 'mac-1',
  target: 'work:0.0',
  title: 'Worker',
  pinnedAt: 1700000000000,
  ref: { nodeId: 'mac-1', session: 'work', target: 'work:0.0' },
};

test('terminal watchlist storage persists valid items and filters malformed entries', async () => {
  storage.clear();
  assert.deepEqual(await watchlistStorage.loadTerminalWatchlist(), []);

  await watchlistStorage.saveTerminalWatchlist([validItem]);
  assert.deepEqual(await watchlistStorage.loadTerminalWatchlist(), [validItem]);

  storage.set(
    watchlistStorage.TERMINAL_WATCHLIST_STORAGE_KEY,
    JSON.stringify([validItem, { id: 'broken' }, null]),
  );
  assert.deepEqual(await watchlistStorage.loadTerminalWatchlist(), [validItem]);
});

test('terminal watchlist storage resets corrupt JSON and handles remove errors gracefully', async () => {
  storage.clear();
  storage.set(watchlistStorage.TERMINAL_WATCHLIST_STORAGE_KEY, '{not-valid-json');

  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    assert.deepEqual(await watchlistStorage.loadTerminalWatchlist(), []);
    assert.equal(storage.has(watchlistStorage.TERMINAL_WATCHLIST_STORAGE_KEY), false);

    storage.set(watchlistStorage.TERMINAL_WATCHLIST_STORAGE_KEY, '{still-corrupt');
    failNextRemove = new Error('remove locked');
    assert.deepEqual(await watchlistStorage.loadTerminalWatchlist(), []);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length, 3);
});

test('terminal watchlist storage propagates write failures to caller', async () => {
  storage.clear();
  failNextWrite = new Error('disk full');

  await assert.rejects(() => watchlistStorage.saveTerminalWatchlist([validItem]), /disk full/);
});
