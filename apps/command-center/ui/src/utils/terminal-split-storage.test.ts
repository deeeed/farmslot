import assert from 'node:assert/strict';
import test from 'node:test';

import type { TmuxWorkerWatchItem } from '@farmslot/protocol';

import {
  LAYOUT_KEY,
  NATIVE_PANES_KEY,
  RUN_PANES_KEY,
  SESSION_TRANSPORT_FILTER_KEY,
  STORAGE_KEY,
  WORKER_FILTER_KEY,
  WORKER_PANES_KEY,
  WORKER_WATCHLIST_KEY,
} from '../components/terminal/split-view-model.js';

import {
  loadTerminalSplitPreferences,
  saveTerminalNativePanes,
  saveTerminalSessionsCatalogExpanded,
  saveTerminalSplitPreferences,
  saveTerminalTransportFilter,
  saveTerminalWatchlist,
  saveTerminalWorkerFilter,
  SESSIONS_CATALOG_EXPANDED_KEY,
} from './terminal-split-storage.js';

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

const sampleWatchItem: TmuxWorkerWatchItem = {
  id: 'mac-1:work:0.0',
  nodeId: 'mac-1',
  target: 'work:0.0',
  title: 'Worker',
  pinnedAt: 1700000000000,
  ref: { nodeId: 'mac-1', session: 'work', target: 'work:0.0' },
};

test('terminal split storage round-trips full and incremental preference updates', () => {
  withMemoryStorage((store) => {
    saveTerminalSplitPreferences({
      selectedRuns: ['run-1'],
      selectedSlots: ['slot-1'],
      selectedWorkers: [{ nodeId: 'mac-1', session: 'work', target: 'work:0.0' }],
      selectedNativeSessions: [{ sessionId: 'sess-1', executionNodeId: 'mac-1' }],
      layout: '2x2',
      workerPaneFilter: 'farmslot',
      transportFilter: 'native',
    });
    assert.equal(saveTerminalWatchlist([sampleWatchItem]), true);

    const loaded = loadTerminalSplitPreferences({ includeNativePanes: true });
    assert.equal(loaded.reset, false);
    assert.deepEqual(loaded.selectedSlots, ['slot-1']);
    assert.deepEqual(loaded.selectedRuns, ['run-1']);
    assert.equal(loaded.selectedWorkers.length, 1);
    assert.equal(loaded.selectedNativeSessions?.length, 1);
    assert.equal(loaded.workerWatchItems.length, 1);
    assert.equal(loaded.workerPaneFilter, 'farmslot');
    assert.equal(loaded.transportFilter, 'native');
    assert.equal(loaded.layout, '2x2');

    const withoutNative = loadTerminalSplitPreferences({ includeNativePanes: false });
    assert.equal(withoutNative.selectedNativeSessions, undefined);

    assert.equal(saveTerminalNativePanes([]), true);
    assert.equal(store.get(NATIVE_PANES_KEY), '[]');
    assert.equal(saveTerminalWorkerFilter('all'), true);
    assert.equal(store.get(WORKER_FILTER_KEY), 'all');
    assert.equal(saveTerminalTransportFilter('tmux'), true);
    assert.equal(store.get(SESSION_TRANSPORT_FILTER_KEY), 'tmux');
    assert.equal(saveTerminalSessionsCatalogExpanded(true), true);
    assert.equal(store.get(SESSIONS_CATALOG_EXPANDED_KEY), 'true');
    assert.equal(
      loadTerminalSplitPreferences({ includeNativePanes: true }).sessionsCatalogExpanded,
      true,
    );
    assert.equal(saveTerminalSessionsCatalogExpanded(false), true);
    assert.equal(
      loadTerminalSplitPreferences({ includeNativePanes: true }).sessionsCatalogExpanded,
      false,
    );
  });
});

test('terminal split storage resets corrupt preferences and clears affected keys', () => {
  withMemoryStorage((store) => {
    store.set(STORAGE_KEY, '{corrupt json');
    store.set(RUN_PANES_KEY, '["run-1"]');
    store.set(WORKER_PANES_KEY, '[]');
    store.set(NATIVE_PANES_KEY, '[]');
    store.set(WORKER_WATCHLIST_KEY, '[]');
    store.set(WORKER_FILTER_KEY, 'all');
    store.set(SESSION_TRANSPORT_FILTER_KEY, 'native');
    store.set(SESSIONS_CATALOG_EXPANDED_KEY, 'true');
    store.set(LAYOUT_KEY, '2x1');

    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      const loaded = loadTerminalSplitPreferences({ includeNativePanes: true });
      assert.equal(loaded.reset, true);
      assert.deepEqual(loaded.selectedSlots, []);
      assert.deepEqual(loaded.selectedRuns, []);
      assert.deepEqual(loaded.selectedWorkers, []);
      assert.deepEqual(loaded.selectedNativeSessions, []);
      assert.deepEqual(loaded.workerWatchItems, []);
      assert.equal(loaded.transportFilter, 'all');

      store.set(STORAGE_KEY, '{corrupt again');
      const urlPreservingReset = loadTerminalSplitPreferences({ includeNativePanes: false });
      assert.equal(urlPreservingReset.reset, true);
      assert.equal(urlPreservingReset.selectedNativeSessions, undefined);
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(warnings.length, 2);
    assert.equal(store.has(STORAGE_KEY), false);
    assert.equal(store.has(RUN_PANES_KEY), false);
    assert.equal(store.has(WORKER_PANES_KEY), false);
    assert.equal(store.has(NATIVE_PANES_KEY), false);
    assert.equal(store.has(WORKER_WATCHLIST_KEY), false);
    assert.equal(store.has(WORKER_FILTER_KEY), false);
    assert.equal(store.has(SESSION_TRANSPORT_FILTER_KEY), false);
    assert.equal(store.has(SESSIONS_CATALOG_EXPANDED_KEY), false);
    assert.equal(store.get(LAYOUT_KEY), '2x1');
  });
});
