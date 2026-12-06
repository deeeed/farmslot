import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultQuickAskConfig } from '@farmslot/protocol';

import { createQuickAsksStore, type QuickAsksStorage } from './quick-asks';
import { QUICK_ASKS_STORAGE_KEY } from './quick-asks-model';

function createMemoryStorage(initial: Record<string, string> = {}): QuickAsksStorage & {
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

test('hydrates stored config and coalesces concurrent hydrate calls', async () => {
  const storage = createMemoryStorage({
    [QUICK_ASKS_STORAGE_KEY]: JSON.stringify({
      hiddenBuiltInIds: ['terminal-handover'],
      editedBuiltIns: {},
      customPresets: [
        {
          id: 'custom-ship',
          label: 'Ship checklist',
          prompt: 'Verify ship checklist.',
          contexts: ['copilot'],
        },
      ],
    }),
  });
  const store = createQuickAsksStore(storage);

  await Promise.all([store.getState().hydrate(), store.getState().hydrate()]);
  assert.equal(storage.getCalls, 1);
  assert.equal(store.getState().hydrated, true);
  assert.equal(store.getState().config.customPresets.length, 1);
  assert.equal(
    store
      .getState()
      .resolveForContext('terminal')
      .some((item) => item.id === 'terminal-handover'),
    false,
  );
  assert.equal(
    store
      .getState()
      .resolveForContext('copilot')
      .some((item) => item.id === 'custom-ship'),
    true,
  );
});

test('replays pre-hydration mutations onto loaded state and persists serialized writes', async () => {
  let releaseRead: ((value: string | null) => void) | null = null;
  const saved: string[] = [];
  const storage: QuickAsksStorage = {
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

  const store = createQuickAsksStore(storage);
  const hydratePromise = store.getState().hydrate();

  store.getState().addCustom({
    label: 'Smoke test',
    prompt: 'Run smoke tests.',
    contexts: ['session'],
  });
  const optimisticId = store.getState().config.customPresets[0]?.id;
  assert.ok(optimisticId);
  store.getState().updatePreset(optimisticId, {
    label: 'Smoke test updated',
    prompt: 'Run smoke tests thoroughly.',
    contexts: ['session'],
  });
  assert.equal(store.getState().config.customPresets.length, 1);
  assert.equal(saved.length, 0);

  releaseRead!(
    JSON.stringify({
      hiddenBuiltInIds: ['copilot-blocked'],
      editedBuiltIns: {},
      customPresets: [
        {
          id: 'custom-smoke-test',
          label: 'Smoke test',
          prompt: 'Pre-existing stored preset with same label.',
          contexts: ['session'],
        },
      ],
    }),
  );
  await hydratePromise;

  assert.equal(store.getState().hydrated, true);
  assert.deepEqual(store.getState().config.hiddenBuiltInIds, ['copilot-blocked']);
  assert.equal(store.getState().config.customPresets.length, 2);
  assert.equal(
    store.getState().config.customPresets.find((p) => p.id === optimisticId)?.label,
    'Smoke test updated',
  );
  assert.equal(
    store.getState().config.customPresets.find((p) => p.id === 'custom-smoke-test')?.label,
    'Smoke test',
  );
  assert.equal(saved.length, 1);
});

test('handles corrupt JSON recovery, full CRUD mutations, and reset', async () => {
  const storage = createMemoryStorage({
    [QUICK_ASKS_STORAGE_KEY]: '{not-json',
  });
  const store = createQuickAsksStore(storage);
  await store.getState().hydrate();

  assert.equal(store.getState().hydrated, true);
  assert.deepEqual(store.getState().config, defaultQuickAskConfig());
  assert.equal(storage.removeCalls, 1);

  store.getState().addCustom({
    label: 'Audit diff',
    prompt: 'Audit diff for edge cases.',
    contexts: ['run'],
  });
  const id = store.getState().config.customPresets[0]?.id;
  assert.ok(id);

  store.getState().updatePreset(id, {
    label: 'Deep audit',
    prompt: 'Perform deep audit.',
    contexts: ['global'],
  });
  assert.equal(
    store
      .getState()
      .resolveForContext('terminal')
      .some((item) => item.label === 'Deep audit'),
    true,
  );

  store.getState().toggleBuiltInHidden('terminal-error', true);
  store.getState().deleteCustom(id);
  assert.equal(store.getState().config.customPresets.length, 0);

  store.getState().reset();
  assert.deepEqual(store.getState().config, defaultQuickAskConfig());
});

test('retains hydrated=false on transient read failure and retries on mutation', async () => {
  let failRead = true;
  const storage: QuickAsksStorage = {
    getItem: async () => {
      if (failRead) throw new Error('disk busy');
      return null;
    },
    setItem: async () => {},
    removeItem: async () => {},
  };
  const store = createQuickAsksStore(storage);
  await store.getState().hydrate();
  assert.equal(store.getState().hydrated, false);
  assert.match(store.getState().storageError ?? '', /disk busy/);

  failRead = false;
  store.getState().toggleBuiltInHidden('drops-explain', true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.getState().hydrated, true);
  assert.deepEqual(store.getState().config.hiddenBuiltInIds, ['drops-explain']);
});
