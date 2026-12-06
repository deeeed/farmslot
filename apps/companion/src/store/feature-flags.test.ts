import assert from 'node:assert/strict';
import test from 'node:test';

import { createFeatureFlagsStore, type FeatureFlagsStorage } from './feature-flags';
import { FEATURE_FLAGS_STORAGE_KEY } from './feature-flags-model';

function createMemoryStorage(initial: Record<string, string> = {}): FeatureFlagsStorage & {
  data: Map<string, string>;
  getCalls: number;
  setCalls: number;
  removeCalls: number;
} {
  const data = new Map<string, string>(Object.entries(initial));
  const storage = {
    data,
    getCalls: 0,
    setCalls: 0,
    removeCalls: 0,
    async getItem(key: string): Promise<string | null> {
      storage.getCalls += 1;
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    async setItem(key: string, value: string): Promise<void> {
      storage.setCalls += 1;
      data.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      storage.removeCalls += 1;
      data.delete(key);
    },
  };
  return storage;
}

test('hydrates stored overrides, coalesces concurrent hydrate calls, and enforces dependencies', async () => {
  const storage = createMemoryStorage({
    [FEATURE_FLAGS_STORAGE_KEY]: JSON.stringify({ copilot: false, drops: false }),
  });
  const store = createFeatureFlagsStore(storage);

  await Promise.all([store.getState().hydrate(), store.getState().hydrate()]);
  assert.equal(storage.getCalls, 1);
  assert.equal(store.getState().hydrated, true);
  assert.equal(store.getState().flags.copilot, false);
  assert.equal(store.getState().flags.copilotOverlay, false);
  assert.equal(store.getState().flags.drops, false);
});

test('replays pre-hydration mutations onto loaded state and persists serialized writes', async () => {
  let releaseRead: ((value: string | null) => void) | null = null;
  const saved: string[] = [];
  const storage: FeatureFlagsStorage = {
    getItem: () =>
      new Promise<string | null>((resolve) => {
        releaseRead = resolve;
      }),
    setItem: async (_key, value) => {
      saved.push(value);
    },
    removeItem: async () => {
      saved.push('__REMOVED__');
    },
  };

  const store = createFeatureFlagsStore(storage);
  const hydratePromise = store.getState().hydrate();

  // Mutate before hydrate resolves
  store.getState().setFlag('drops', false);
  assert.equal(store.getState().flags.drops, false);
  assert.equal(saved.length, 0);

  releaseRead!(JSON.stringify({ copilotOverlay: false }));
  await hydratePromise;

  assert.equal(store.getState().hydrated, true);
  assert.deepEqual(store.getState().localOverrides, { copilotOverlay: false, drops: false });
  assert.equal(store.getState().flags.copilotOverlay, false);
  assert.equal(store.getState().flags.drops, false);
  assert.equal(saved.length, 1);
  assert.deepEqual(JSON.parse(saved[0]!), { copilotOverlay: false, drops: false });
});

test('supports remote overrides and resetFlags removes persisted local overrides', async () => {
  const storage = createMemoryStorage();
  const store = createFeatureFlagsStore(storage);
  await store.getState().hydrate();

  store.getState().setRemoteOverrides({ drops: false, copilot: false });
  assert.equal(store.getState().flags.drops, false);
  assert.equal(store.getState().flags.copilot, false);
  assert.equal(store.getState().flags.copilotOverlay, false);

  store.getState().setFlag('copilot', true);
  assert.equal(store.getState().flags.copilot, true);
  assert.equal(store.getState().flags.copilotOverlay, true);
  assert.equal(store.getState().flags.drops, false);

  store.getState().resetFlags();
  assert.deepEqual(store.getState().localOverrides, {});
  assert.equal(store.getState().flags.copilot, false);
  assert.equal(store.getState().flags.drops, false);

  // Flush microtask queue for serialized writeChain
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(storage.data.has(FEATURE_FLAGS_STORAGE_KEY), false);
});

test('recovers from corrupt storage and preserves hydrated=false on transient read failure', async () => {
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    const corruptStorage = createMemoryStorage({
      [FEATURE_FLAGS_STORAGE_KEY]: '{not-valid-json',
    });
    const corruptStore = createFeatureFlagsStore(corruptStorage);
    await corruptStore.getState().hydrate();
    assert.equal(corruptStore.getState().hydrated, true);
    assert.equal(corruptStorage.removeCalls, 1);
    assert.equal(corruptStore.getState().flags.copilot, true);

    let failNextRead = true;
    const recoveredWrites: string[] = [];
    const flakyStorage: FeatureFlagsStorage = {
      getItem: async () => {
        if (failNextRead) {
          failNextRead = false;
          throw new Error('disk locked');
        }
        return JSON.stringify({ copilotOverlay: false });
      },
      setItem: async (_key, value) => {
        recoveredWrites.push(value);
      },
      removeItem: async () => undefined,
    };
    const flakyStore = createFeatureFlagsStore(flakyStorage);
    await flakyStore.getState().hydrate();
    assert.equal(flakyStore.getState().hydrated, false);
    assert.match(flakyStore.getState().storageError ?? '', /disk locked/);

    // Subsequent toggle triggers retry hydration and flushes the queued override cleanly.
    flakyStore.getState().setFlag('drops', false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(flakyStore.getState().hydrated, true);
    assert.equal(flakyStore.getState().storageError, null);
    assert.deepEqual(flakyStore.getState().localOverrides, {
      copilotOverlay: false,
      drops: false,
    });
    assert.equal(recoveredWrites.length, 1);
    assert.deepEqual(JSON.parse(recoveredWrites[0]!), {
      copilotOverlay: false,
      drops: false,
    });
  } finally {
    console.warn = originalWarn;
  }
});
