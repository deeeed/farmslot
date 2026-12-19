import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { ORCHESTRATOR_WATCHLIST_STORAGE_KEY, type WatchlistItem } from './watchlist-model';

mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
});

test('hydrate shares a single in-flight read and merges pre-hydration toggles with stored items', async () => {
  const { createWatchlistStore } = await import('./watchlist');

  const storedItem: WatchlistItem = {
    kind: 'run',
    id: 'run:run-stored',
    runId: 'run-stored',
    slotId: 'slot-1',
    title: 'Stored Run',
    addedAt: '2026-12-05T09:00:00.000Z',
  };

  let getItemCalls = 0;
  let resolveRead!: (value: string | null) => void;
  const savedPayloads: string[] = [];

  const store = createWatchlistStore({
    getItem: () => {
      getItemCalls += 1;
      return new Promise<string | null>((resolve) => {
        resolveRead = resolve;
      });
    },
    setItem: async (_key, value) => {
      savedPayloads.push(value);
    },
    removeItem: async () => undefined,
  });

  // Start two concurrent hydrate() calls — only one storage read should execute.
  const firstHydrate = store.getState().hydrate();
  const secondHydrate = store.getState().hydrate();
  assert.equal(getItemCalls, 1);

  // User pins a run BEFORE cold-start hydration finishes.
  store.getState().toggleRunWatch({
    runId: 'run-early',
    slotId: 'slot-2',
    title: 'Early Toggle Run',
  });
  assert.equal(store.getState().isRunWatched('run-early'), true);
  // Pre-hydration toggle must not overwrite stored items before hydrate resolves.
  assert.equal(savedPayloads.length, 0);

  resolveRead(JSON.stringify([storedItem]));
  await Promise.all([firstHydrate, secondHydrate]);

  assert.equal(store.getState().hydrated, true);
  assert.equal(store.getState().storageError, null);
  assert.deepEqual(
    store.getState().items.map((item) => item.id),
    ['run:run-early', 'run:run-stored'],
  );
  // Merged list was persisted once after hydration completed.
  assert.equal(savedPayloads.length, 1);
  const persisted = JSON.parse(savedPayloads[0]!) as WatchlistItem[];
  assert.deepEqual(
    persisted.map((item) => item.id),
    ['run:run-early', 'run:run-stored'],
  );
});

test('watchlist store serializes concurrent writes and records/clears storageError', async () => {
  const { createWatchlistStore } = await import('./watchlist');

  let failNextWrite = true;
  const writes: string[] = [];

  const store = createWatchlistStore({
    getItem: async () => null,
    setItem: async (key, value) => {
      assert.equal(key, ORCHESTRATOR_WATCHLIST_STORAGE_KEY);
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('disk full');
      }
      writes.push(value);
    },
    removeItem: async () => undefined,
  });

  await store.getState().hydrate();
  assert.equal(store.getState().storageError, null);

  // First write fails -> storageError is recorded.
  store.getState().toggleRunWatch({ runId: 'run-1', title: 'Run 1' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(store.getState().storageError ?? '', /disk full/);

  // Subsequent write succeeds -> storageError clears and latest state is persisted.
  store.getState().toggleNativeWatch({
    sessionId: 'sess-1',
    executionNodeId: 'local',
    title: 'Session 1',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.getState().storageError, null);
  assert.equal(writes.length, 1);
  const persisted = JSON.parse(writes[0]!) as WatchlistItem[];
  assert.deepEqual(
    persisted.map((item) => item.id),
    ['native:local:sess-1', 'run:run-1'],
  );
});

test('failed storage read keeps hydrated=false so saved watchlist is never wiped and pre-hydration pin stays idempotent', async () => {
  const { createWatchlistStore } = await import('./watchlist');

  const storedItem: WatchlistItem = {
    kind: 'run',
    id: 'run:run-already',
    runId: 'run-already',
    title: 'Already Saved',
    addedAt: '2026-12-05T09:00:00.000Z',
  };

  let failRead = true;
  const writes: string[] = [];

  const store = createWatchlistStore({
    getItem: async () => {
      if (failRead) {
        failRead = false;
        throw new Error('storage offline');
      }
      return JSON.stringify([storedItem]);
    },
    setItem: async (_key, value) => {
      writes.push(value);
    },
    removeItem: async () => undefined,
  });

  // First hydrate fails -> hydrated remains false and storageError is recorded.
  await store.getState().hydrate();
  assert.equal(store.getState().hydrated, false);
  assert.match(store.getState().storageError ?? '', /storage offline/);

  // User pins an item already present in storage while unhydrated -> must not write or unpin on retry.
  store.getState().toggleRunWatch({ runId: 'run-already', title: 'Already Saved' });
  assert.equal(writes.length, 0);

  // Retry hydrate succeeds -> item stays pinned (idempotent pin intent) and storageError clears.
  await store.getState().hydrate();
  assert.equal(store.getState().hydrated, true);
  assert.equal(store.getState().storageError, null);
  assert.deepEqual(
    store.getState().items.map((item) => item.id),
    ['run:run-already'],
  );
});

test('an identity inherits the device-wide list, keeps pins it cannot show and switches cleanly', async () => {
  const { createWatchlistStore } = await import('./watchlist');
  const addedAt = '2026-12-05T09:00:00.000Z';
  const data = new Map([
    [
      ORCHESTRATOR_WATCHLIST_STORAGE_KEY,
      JSON.stringify([{ kind: 'run', runId: 'run-1', title: 'Run 1', slotId: 'slot-1', addedAt }]),
    ],
  ]);
  const store = createWatchlistStore({
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => void data.set(key, value),
    removeItem: async (key) => void data.delete(key),
  });
  const ids = () => store.getState().items.map((item) => item.id);
  const ada = { id: 'ada', gatewayUrl: 'ws://farm/', inherit: true };
  await store.getState().hydrate(ada);
  assert.deepEqual(ids(), ['run:run-1']);

  const run = { kind: 'run' as const, runId: 'run-1', label: 'Renamed', createdAt: addedAt };
  const slot = { kind: 'slot' as const, slotId: 'slot-9', createdAt: addedAt };
  const synced = [{ kind: 'copilot' as const, pinned: true, createdAt: addedAt }, run, slot];
  store.getState().adopt({ entries: synced, base: synced });
  assert.deepEqual(ids(), ['run:run-1', 'slot:slot-9']);
  const [shownRun] = store.getState().items;
  assert.equal(shownRun?.title, 'Renamed');
  assert.equal(shownRun?.slotId, 'slot-1', 'details this phone knew are kept');

  store.getState().toggleNativeWatch({ sessionId: 's', executionNodeId: 'local', title: 'Chat' });
  store.getState().removeItem('run:run-1');
  const kinds = () => store.getState().pins.map((pin) => pin.kind);
  assert.deepEqual(kinds(), ['copilot', 'native', 'slot']);
  assert.deepEqual(store.getState().base, synced);

  await store.getState().hydrate({ ...ada, id: 'ada-reissued', inherit: false });
  assert.deepEqual(ids(), []);
  await store.getState().hydrate({ ...ada, id: 'bob' });
  assert.deepEqual(ids(), [], 'ada took over the device-wide list of this gateway');
  await store.getState().hydrate(ada);
  assert.deepEqual(kinds(), ['copilot', 'native', 'slot']);
  assert.deepEqual(store.getState().base, synced);
});
