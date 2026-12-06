import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ATTENTION_PREFS_STORAGE_KEY,
  type AttentionPrefsStorage,
  createAttentionPrefsStore,
  normalizeAttentionPrefs,
} from './attention-prefs';

function createMemoryStorage(initial?: Record<string, string>): AttentionPrefsStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => {
      data.set(key, value);
    },
  };
}

test('attention preferences default on and retain explicit opt-outs', () => {
  assert.deepEqual(normalizeAttentionPrefs(undefined), {
    enabled: true,
    sound: true,
    haptics: true,
  });
  assert.deepEqual(normalizeAttentionPrefs(null), {
    enabled: true,
    sound: true,
    haptics: true,
  });
  assert.deepEqual(normalizeAttentionPrefs({ enabled: false, haptics: false }), {
    enabled: false,
    sound: true,
    haptics: false,
  });
});

test('createAttentionPrefsStore migrates legacy prefs and persists category, watchlistOnly, snooze, and reset', async () => {
  const storage = createMemoryStorage({
    [ATTENTION_PREFS_STORAGE_KEY]: JSON.stringify({
      enabled: true,
      sound: false,
      haptics: true,
    }),
  });
  const store = createAttentionPrefsStore(storage);
  await store.getState().init();

  assert.equal(store.getState().initialized, true);
  assert.equal(store.getState().sound, false);
  assert.equal(store.getState().watchlistOnly, false);
  assert.equal(store.getState().categories.copilot, true);

  store.getState().setCategory('runCompleted', false);
  store.getState().setWatchlistOnly(true);
  store.getState().snooze(60_000, 10_000);

  assert.equal(store.getState().categories.runCompleted, false);
  assert.equal(store.getState().watchlistOnly, true);
  assert.equal(store.getState().snoozedUntilMs, 70_000);

  // Allow queued async storage writes to settle.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const persisted = JSON.parse(storage.data.get(ATTENTION_PREFS_STORAGE_KEY) ?? '{}');
  assert.equal(persisted.categories.runCompleted, false);
  assert.equal(persisted.watchlistOnly, true);
  assert.equal(persisted.snoozedUntilMs, 70_000);

  store.getState().clearSnooze();
  assert.equal(store.getState().snoozedUntilMs, null);

  store.getState().resetPrefs();
  assert.equal(store.getState().sound, true);
  assert.equal(store.getState().watchlistOnly, false);
  assert.equal(store.getState().categories.runCompleted, true);
});

test('createAttentionPrefsStore replays pre-hydration mutations on top of loaded storage', async () => {
  const storage = createMemoryStorage({
    [ATTENTION_PREFS_STORAGE_KEY]: JSON.stringify({
      enabled: true,
      sound: false,
      haptics: true,
      categories: { violations: false },
    }),
  });
  const store = createAttentionPrefsStore(storage);

  // Mutate before init resolves.
  store.getState().setWatchlistOnly(true);
  await store.getState().init();

  assert.equal(store.getState().initialized, true);
  assert.equal(store.getState().sound, false);
  assert.equal(store.getState().categories.violations, false);
  assert.equal(store.getState().watchlistOnly, true);
});
