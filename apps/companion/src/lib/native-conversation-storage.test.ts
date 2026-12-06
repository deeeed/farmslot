import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createInteractiveCardReceiptStore,
  createNativeConversationStorage,
  nativeConversationStorageKey,
} from './native-conversation-storage';

test('same-profile account changes cannot restore another principal draft or command lock', () => {
  const identity = {
    profile: 'same-profile',
    gatewayUrl: 'ws://localhost:19777',
    principalId: 'a',
    node: 'remote',
    sessionId: 'session',
    runId: 'run',
    contextId: 'context',
    leaseId: 'lease',
  };
  const key = nativeConversationStorageKey(identity);
  for (const field of [
    'profile',
    'gatewayUrl',
    'principalId',
    'node',
    'sessionId',
    'runId',
    'contextId',
    'leaseId',
  ] as const) {
    assert.notEqual(nativeConversationStorageKey({ ...identity, [field]: 'other' }), key, field);
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('a remounted controller restores the latest edit after all earlier writes finish', async () => {
  const first = deferred();
  let saved: string | null = null;
  let count = 0;
  const storage = createNativeConversationStorage({
    getItem: async () => saved,
    setItem: async (_key, value) => {
      if (++count === 1) await first.promise;
      saved = value;
    },
  });
  const earlier = storage.write('profile/session/lease', 'old draft');
  const latest = JSON.stringify({
    draft: 'focused unsent edit',
    pending: { commandId: 'same-command' },
    responses: ['same-approval'],
  });
  const edit = storage.write('profile/session/lease', latest);
  let restored = false;
  const remount = storage.read('profile/session/lease').then((value) => {
    restored = true;
    return value;
  });
  await Promise.resolve();
  assert.equal(restored, false);
  first.resolve();
  await Promise.all([earlier, edit]);
  assert.equal(await remount, latest);
  assert.equal(saved, latest);
});

test('different profile, session and worker lease keys never share writes or wait queues', async () => {
  const blocked = deferred();
  const values = new Map<string, string>();
  const storage = createNativeConversationStorage({
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => {
      if (key === 'profile-a/session-a/lease-a') await blocked.promise;
      values.set(key, value);
    },
  });
  const first = storage.write('profile-a/session-a/lease-a', 'private draft');
  for (const key of [
    'profile-b/session-a/lease-a',
    'profile-a/session-b/lease-a',
    'profile-a/session-a/lease-b',
  ]) {
    assert.equal(await storage.read(key), null);
    await storage.write(key, key);
    assert.equal(await storage.read(key), key);
  }
  blocked.resolve();
  await first;
  assert.equal(await storage.read('profile-a/session-a/lease-a'), 'private draft');
});

test('failed writes reach callers and restoring readers, while later edits can retry', async () => {
  const first = deferred();
  let fail = true;
  let saved: string | null = null;
  const storage = createNativeConversationStorage({
    getItem: async () => saved,
    setItem: async (_key, value) => {
      await first.promise;
      if (fail) throw new Error('disk full');
      saved = value;
    },
  });
  const write = assert.rejects(storage.write('session', 'edit'), /disk full/);
  const restore = assert.rejects(storage.read('session'), /disk full/);
  first.resolve();
  await Promise.all([write, restore]);
  fail = false;
  await storage.write('session', 'retry');
  assert.equal(await storage.read('session'), 'retry');
});

test('remounts wait for an unsent answer rollback while its submitter receives the failure', async () => {
  const prepared = deferred();
  const changed = deferred();
  let saved: string | null = null;
  const storage = createNativeConversationStorage({
    getItem: async () => saved,
    setItem: async (_key, value) => {
      saved = value;
    },
  });
  const submission = storage.transition('session', async () => {
    await storage.write('session', 'answer reserved');
    prepared.resolve();
    await changed.promise;
    await storage.write('session', 'answer not sent');
    throw new Error('run binding changed before submission');
  });
  const failure = assert.rejects(submission, /run binding changed/);
  await prepared.promise;
  let restored = false;
  const remount = storage.read('session').then((value) => {
    restored = true;
    return value;
  });
  await Promise.resolve();
  assert.equal(restored, false);
  changed.resolve();
  await failure;
  assert.equal(await remount, 'answer not sent');
});

test('a control transition refuses another action instead of queueing it and leaves other keys free', async () => {
  const settled = deferred();
  let called = false;
  const storage = createNativeConversationStorage({
    getItem: async () => null,
    setItem: async () => undefined,
  });
  const first = storage.transition('session', () => settled.promise);
  await assert.rejects(
    storage.transition('session', async () => {
      called = true;
    }),
    /controls are still settling/,
  );
  assert.equal(await storage.read('other-session'), null);
  assert.equal(await storage.transition('other-session', async () => 'independent'), 'independent');
  settled.resolve();
  await first;
  assert.equal(called, false);
  assert.equal(await storage.transition('session', async () => 'explicit retry'), 'explicit retry');
});

test('a storage failure during control preparation also reaches a waiting remount', async () => {
  const blocked = deferred();
  const storage = createNativeConversationStorage({
    getItem: async () => 'old controls',
    setItem: async () => {
      await blocked.promise;
      throw new Error('disk full during preparation');
    },
  });
  const submitter = assert.rejects(
    storage.transition('session', () => storage.write('session', 'new controls')),
    /disk full during preparation/,
  );
  const remount = assert.rejects(storage.read('session'), /disk full during preparation/);
  blocked.resolve();
  await Promise.all([submitter, remount]);
});

test('interactive card receipt store persists queued and settled receipts with remove and bounded LRU eviction', async () => {
  const backing = new Map<string, string>();
  const store = createInteractiveCardReceiptStore(
    {
      getItem: async (key) => backing.get(key) ?? null,
      setItem: async (key, value) => {
        backing.set(key, value);
      },
    },
    2,
  );

  // Queued receipts persist across navigation/reload so they reconcile on return, and can be removed on cancel.
  await store.save('local:s1:1:0', { phase: 'queued', commandId: 'cmd-1', summary: 'Pending' });
  assert.deepEqual(await store.load(), {
    'local:s1:1:0': { phase: 'queued', commandId: 'cmd-1', summary: 'Pending' },
  });
  await store.remove('local:s1:1:0');
  assert.deepEqual(await store.load(), {});

  await store.save('local:s1:1:0', { phase: 'submitted', summary: 'Canary' });
  await store.save('local:s1:2:0', {
    phase: 'dispatched',
    runId: 'run-99',
    summary: 'farmslot-farm · review-pr',
  });
  // Refresh LRU recency on 1:0, then add 3:0 -> 2:0 should be evicted, 1:0 and 3:0 kept.
  await store.save('local:s1:1:0', { phase: 'submitted', summary: 'Canary' });
  await store.save('local:s1:3:0', { phase: 'dismissed' });

  const loaded = await store.load();
  assert.deepEqual(loaded, {
    'local:s1:1:0': { phase: 'submitted', summary: 'Canary' },
    'local:s1:3:0': { phase: 'dismissed' },
  });
});

test('debounced draft writes coalesce rapid keystrokes and flush on read, unmount, or immediate write', async () => {
  const writes: Array<{ key: string; value: string }> = [];
  const values = new Map<string, string>();
  const storage = createNativeConversationStorage(
    {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => {
        writes.push({ key, value });
        values.set(key, value);
      },
    },
    30,
  );

  // Rapid keystrokes coalesce into a single storage write after the debounce window.
  const k1 = storage.writeDebounced('session-a', 'h');
  const k2 = storage.writeDebounced('session-a', 'he');
  const k3 = storage.writeDebounced('session-a', 'hello');
  assert.equal(writes.length, 0);
  await Promise.all([k1, k2, k3]);
  assert.deepEqual(writes, [{ key: 'session-a', value: 'hello' }]);

  // An immediate write (e.g. send/blur) cancels a pending debounced write so stale text cannot overwrite it.
  writes.length = 0;
  const staleDraft = storage.writeDebounced('session-a', 'draft before send', 40);
  await storage.write('session-a', 'sent-cleared');
  await staleDraft;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(writes, [{ key: 'session-a', value: 'sent-cleared' }]);

  // Explicit flush (e.g. unmount) persists pending debounced draft immediately.
  writes.length = 0;
  const pendingFlush = storage.writeDebounced('session-b', 'before unmount', 1_000);
  assert.equal(writes.length, 0);
  await storage.flush('session-b');
  await pendingFlush;
  assert.deepEqual(writes, [{ key: 'session-b', value: 'before unmount' }]);

  // Remount read flushes pending debounced draft before reading from backing storage.
  writes.length = 0;
  const pendingRead = storage.writeDebounced('session-c', 'typed before remount', 1_000);
  assert.equal(await storage.read('session-c'), 'typed before remount');
  await pendingRead;
  assert.deepEqual(writes, [{ key: 'session-c', value: 'typed before remount' }]);
});
