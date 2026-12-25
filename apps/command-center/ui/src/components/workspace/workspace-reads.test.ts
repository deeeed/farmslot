import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  type GatewayResourceCache,
  type ResourceCacheTransport,
  resourceQuery,
  type ResourceReadResult,
} from '@farmslot/protocol/client-cache';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';

let cache: GatewayResourceCache | undefined;
let owner = 'first-owner';
const ownerListeners = new Set<() => void>();
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => cache,
    getResourceNativeOwnerId: () => owner,
    getResourceWorkspaceKey: () => owner,
    subscribeResourceCache: (listener: () => void) => {
      ownerListeners.add(listener);
      return () => ownerListeners.delete(listener);
    },
  },
});
const { WorkspaceReads, WorkspaceReadUnavailableError } = await import('./workspace-reads.js');

test('workspace views share canonical reads, stale data cannot authorize edits, and former owner responses are dropped', async (t) => {
  const query = resourceQuery<{ content: string }>('fs.read', {
    slotId: 'slot',
    runId: 'run',
    path: 'opened.ts',
  });
  let requests = 0;
  let resolveRead!: (reply: unknown) => void;
  let rejectRead!: (error: Error) => void;
  const transport: ResourceCacheTransport = {
    getConnection: () => ({
      id: 1,
      connected: true,
      authMode: 'none',
      scope: { gatewayUrl: 'ws://workspace.test' },
      capabilities: {
        httpBearerAuth: true,
        voiceInstructionFormatting: false,
        resourceChanges: {
          version: 1,
          epoch: 'workspace',
          versionLists: false,
          observedReads: 1,
          workspaceReads: 1,
        },
      },
    }),
    resynchronize() {},
    onConnectionChange: () => () => {},
    onResourceChanged: () => () => {},
    request: <T>() => {
      requests++;
      return new Promise((resolve, reject) => {
        rejectRead = reject;
        resolveRead = resolve as (reply: unknown) => void;
      }) as Promise<ResourceReadResult<T>>;
    },
  };
  const ownedCache = createGatewayResourceCache({ transport });
  cache = ownedCache;
  const firstHost = new FakeControllerHost();
  const secondHost = new FakeControllerHost();
  let retired = 0;
  let onFirstChanged = () => {};
  const first = new WorkspaceReads(
    firstHost,
    () => onFirstChanged(),
    () => 'run',
    () => retired++,
  );
  const second = new WorkspaceReads(
    secondHost,
    () => {},
    () => 'run',
  );
  firstHost.connect();
  secondHost.connect();
  t.after(async () => {
    firstHost.disconnect();
    secondHost.disconnect();
    await ownedCache.dispose();
    cache = undefined;
    owner = 'first-owner';
  });
  const firstValues: string[] = [];
  const secondValues: string[] = [];
  const a = first.read<{ content: string }>(
    'fs.read',
    { slotId: 'slot', path: 'opened.ts' },
    (row) => firstValues.push(row.content),
  );
  const b = second.read<{ content: string }>(
    'fs.read',
    { path: 'opened.ts', slotId: 'slot' },
    (row) => secondValues.push(row.content),
  );
  const end = Date.now() + 500;
  while (!resolveRead && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(requests, 1);
  assert.equal(first.ready, false);
  rejectRead(
    Object.assign(new Error('The local file watches are still arming.'), {
      code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
    }),
  );
  await assert.rejects(a, WorkspaceReadUnavailableError);
  await assert.rejects(b, WorkspaceReadUnavailableError);
  assert.equal(first.error, '');
  assert.equal(first.status, '');
  assert.equal(first.ready, false);
  assert.equal(first.settledOrUnavailable, true);
  const supported = ownedCache.retry(query);
  const supportedEnd = Date.now() + 2000;
  while (requests < 2 && Date.now() < supportedEnd)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(requests, 2);
  resolveRead({
    data: { content: 'saved' },
    resourceState: {
      epoch: 'workspace',
      dependencies: query.dependencies.map((key) => ({ key, revision: 0 })),
    },
  });
  await supported;
  assert.equal(first.ready, true);
  assert.equal(second.ready, true);
  const saved = ownedCache.read(query).data;
  assert(first.hasData && first.owns(saved));
  // A watch revision changing is an ordinary refresh, not a visible error or failed read.
  const changingQuery = resourceQuery<{ content: string }>('fs.read', {
    slotId: 'slot',
    runId: 'run',
    path: 'changing.ts',
  });
  const changing = first.read<{ content: string }>(
    'fs.read',
    { slotId: 'slot', path: 'changing.ts' },
    () => {},
  );
  let changingSettled = false;
  void changing.then(
    () => {
      changingSettled = true;
    },
    () => {
      changingSettled = true;
    },
  );
  const changingDeadline = Date.now() + 2000;
  while (requests < 3 && Date.now() < changingDeadline)
    await new Promise((resolve) => setTimeout(resolve, 1));
  rejectRead(
    Object.assign(new Error('Workspace contents changed during the read'), {
      code: 'RESOURCE_OBSERVATION_CHANGED',
    }),
  );
  const changedDeadline = Date.now() + 2000;
  while (
    !first.stateOf('fs.read', { slotId: 'slot', path: 'changing.ts' })?.error &&
    Date.now() < changedDeadline
  )
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(first.error, '');
  assert.equal(changingSettled, false);
  const changedRetry = ownedCache.retry(changingQuery);
  const retryDeadline = Date.now() + 2000;
  while (requests < 4 && Date.now() < retryDeadline)
    await new Promise((resolve) => setTimeout(resolve, 1));
  resolveRead({
    data: { content: 'current' },
    resourceState: {
      epoch: 'workspace',
      dependencies: changingQuery.dependencies.map((key) => ({ key, revision: 0 })),
    },
  });
  await Promise.all([changing, changedRetry]);
  first.drop('fs.read', { slotId: 'slot', path: 'changing.ts' });
  // The same UNAVAILABLE code also wraps real producer failures; those must reject.
  const denied = first.read('fs.read', { slotId: 'slot', path: 'forbidden.ts' }, () =>
    assert.fail('A failed read cannot apply data'),
  );
  const failureEnd = Date.now() + 2000;
  while (requests < 5 && Date.now() < failureEnd)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(requests, 5);
  rejectRead(
    Object.assign(new Error('EACCES: permission denied, watch workspace'), {
      code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
    }),
  );
  await assert.rejects(denied, /EACCES/);
  assert.match(first.error, /EACCES/);
  assert.equal(first.ready, false);
  let toldReady = false;
  onFirstChanged = () => {
    toldReady = first.ready;
  };
  first.drop('fs.read', { slotId: 'slot', path: 'forbidden.ts' });
  assert.equal(first.ready, true);
  assert.equal(toldReady, true, 'the view hears that the failed read is gone');
  // Switching profiles retires rendered bytes immediately, before another reply is available.
  const refreshing = ownedCache.retry(query);
  const deadline = Date.now() + 500;
  while (requests < 6 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(requests, 6);
  cache = undefined;
  owner = 'replacement-owner';
  for (const listener of ownerListeners) listener();
  assert.equal(retired, 1);
  assert.equal(first.hasData, false);
  assert.equal(first.owns(saved), false);
  assert.equal(first.ready, false);
  resolveRead({
    data: { content: 'former-response' },
    resourceState: {
      epoch: 'workspace',
      dependencies: query.dependencies.map((key) => ({ key, revision: 0 })),
    },
  });
  await refreshing;
  firstHost.disconnect();
  secondHost.disconnect();
  assert.deepEqual(firstValues, ['saved']);
  assert.deepEqual(secondValues, ['saved']);
});

test('saved opened files hydrate without a connection and never grant current workspace actions', async (t) => {
  const query = resourceQuery<{ content: string }>('fs.read', {
    slotId: 'cold-slot',
    path: 'opened.txt',
  });
  const scope = { gatewayUrl: 'ws://cold-workspace.test' };
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority: { roles: [], workspaceAccess: 'farm' } });
  await store.putQuery({
    id: query.id,
    data: { content: 'saved offline' },
    observedAt: 123,
    bytes: 27,
  });
  const transport: ResourceCacheTransport = {
    getConnection: () => ({ id: 0, connected: false, authMode: 'none', scope }),
    onConnectionChange: () => () => {},
    onResourceChanged: () => () => {},
    resynchronize() {},
    request: () => assert.fail('Offline hydration cannot issue a gateway read'),
  };
  const savedCache = createGatewayResourceCache({ transport, store });
  cache = savedCache;
  const host = new FakeControllerHost();
  const reads = new WorkspaceReads(host);
  host.connect();
  t.after(async () => {
    host.disconnect();
    await savedCache.dispose();
    cache = undefined;
  });
  let rendered = '';
  const data = await reads.read<{ content: string }>('fs.read', query.params, (value) => {
    rendered = value.content;
  });
  assert.equal(rendered, 'saved offline');
  assert.equal(reads.ready, false);
  assert.equal(reads.hasData, true);
  assert.equal(reads.owns(data), true);
  assert.equal(savedCache.read(query).observedAt, 123);
});

test('one read is found by the name read gives it, run pin included', async (t) => {
  const params = { slotId: 'pinned-slot', path: 'opened.txt' };
  const pinned = resourceQuery<{ content: string }>('fs.read', { ...params, runId: 'run-1' });
  const scope = { gatewayUrl: 'ws://pinned-workspace.test' };
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority: { roles: [], workspaceAccess: 'farm' } });
  await store.putQuery({ id: pinned.id, data: { content: 'saved' }, observedAt: 456, bytes: 18 });
  const transport: ResourceCacheTransport = {
    getConnection: () => ({ id: 0, connected: false, authMode: 'none', scope }),
    onConnectionChange: () => () => {},
    onResourceChanged: () => () => {},
    resynchronize() {},
    request: () => assert.fail('Offline hydration cannot issue a gateway read'),
  };
  const savedCache = createGatewayResourceCache({ transport, store });
  cache = savedCache;
  const host = new FakeControllerHost();
  const reads = new WorkspaceReads(
    host,
    () => {},
    () => 'run-1',
  );
  host.connect();
  t.after(async () => {
    host.disconnect();
    await savedCache.dispose();
    cache = undefined;
    owner = 'first-owner';
  });
  await reads.read('fs.read', params, () => {});
  assert.equal(reads.stateOf('fs.read', params)?.observedAt, 456);
  assert.equal(reads.stateOf('fs.read', { ...params, path: 'other.txt' }), undefined);
  owner = 'another-owner';
  assert.equal(reads.stateOf('fs.read', params), undefined, 'another owner sees nothing');
  owner = 'first-owner';
  host.disconnect();
  assert.equal(reads.stateOf('fs.read', params), undefined);
});

test(
  'expected read absence rejects with WorkspaceReadUnavailableError, clears loading status, and settles native unsupported reads',
  { timeout: 5000 },
  async (t) => {
    const transport: ResourceCacheTransport = {
      getConnection: () => ({
        id: 1,
        connected: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://absent.test' },
        capabilities: {
          httpBearerAuth: true,
          voiceInstructionFormatting: false,
          resourceChanges: {
            version: 1,
            epoch: 'absent',
            versionLists: false,
            observedReads: 1,
            workspaceReads: 1,
          },
        },
      }),
      resynchronize() {},
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      request: () =>
        Promise.reject(
          Object.assign(new Error('Run no longer owns this slot workspace'), {
            code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
          }),
        ),
    };
    const ownedCache = createGatewayResourceCache({ transport });
    cache = ownedCache;
    const host = new FakeControllerHost();
    const reads = new WorkspaceReads(
      host,
      () => {},
      () => 'completed-run',
    );
    host.connect();
    t.after(async () => {
      host.disconnect();
      await ownedCache.dispose();
      cache = undefined;
      owner = 'first-owner';
    });

    await assert.rejects(
      reads.read('fs.list', { slotId: 'slot-1', path: '.' }, () =>
        assert.fail('Expected absence cannot apply data'),
      ),
      (err: unknown) =>
        err instanceof WorkspaceReadUnavailableError &&
        err.message === 'Run no longer owns this slot workspace',
    );
    assert.equal(reads.error, '');
    assert.equal(reads.errorFor('fs.list'), '');
    assert.equal(reads.status, '');
    assert.equal(reads.ready, false);
    assert.equal(reads.hasData, false);
    assert.equal(reads.settledOrUnavailable, true);

    // Native workspace reads without a saved authenticated reader must also settle, not hang.
    owner = '';
    const nativeReads = new WorkspaceReads(host);
    host.connect();
    await assert.rejects(
      nativeReads.read('native.session.workspace.changes', { sessionId: 's1' }, () => {}),
      (err: unknown) =>
        err instanceof WorkspaceReadUnavailableError &&
        /saved authenticated reader/i.test(err.message),
    );
    assert.equal(nativeReads.ready, false);
    assert.match(nativeReads.error, /saved authenticated reader/i);
    assert.match(
      nativeReads.errorFor('native.session.workspace.changes'),
      /saved authenticated reader/i,
    );
    assert.equal(nativeReads.errorFor('fs.list'), '');
  },
);

test(
  'a real read failure arriving after an initial expected absence surfaces through errorFor and changed',
  { timeout: 5000 },
  async (t) => {
    let failWith: Error = Object.assign(new Error('The local file watches are still arming.'), {
      code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
    });
    const transport: ResourceCacheTransport = {
      getConnection: () => ({
        id: 1,
        connected: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://late-error.test' },
        capabilities: {
          httpBearerAuth: true,
          voiceInstructionFormatting: false,
          resourceChanges: {
            version: 1,
            epoch: 'late-error',
            versionLists: false,
            observedReads: 1,
            workspaceReads: 1,
          },
        },
      }),
      resynchronize() {},
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      request: () => Promise.reject(failWith),
    };
    const ownedCache = createGatewayResourceCache({ transport });
    cache = ownedCache;
    owner = 'late-error-owner';
    const host = new FakeControllerHost();
    const seenErrors: string[] = [];
    const reads = new WorkspaceReads(host, () => {
      const err = reads.errorFor('git.branchDiff');
      if (err) seenErrors.push(err);
    });
    host.connect();
    t.after(async () => {
      host.disconnect();
      await ownedCache.dispose();
      cache = undefined;
      owner = 'first-owner';
    });

    await assert.rejects(
      reads.read('git.branchDiff', { slotId: 'slot-1', base: 'main' }, () => {}),
      WorkspaceReadUnavailableError,
    );
    assert.equal(reads.errorFor('git.branchDiff'), '');
    assert.deepEqual(seenErrors, []);

    failWith = Object.assign(new Error('EACCES: permission denied'), {
      code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
    });
    await reads.retry();
    assert.match(reads.errorFor('git.branchDiff'), /EACCES/);
    assert.ok(seenErrors.some((msg) => /EACCES/.test(msg)));
  },
);

test('a failed read keeps its error code for the preview', { timeout: 5000 }, async (t) => {
  const transport: ResourceCacheTransport = {
    getConnection: () => ({
      id: 1,
      connected: true,
      authMode: 'none',
      scope: { gatewayUrl: 'ws://not-found.test' },
      capabilities: {
        httpBearerAuth: true,
        voiceInstructionFormatting: false,
        resourceChanges: {
          version: 1,
          epoch: 'not-found',
          versionLists: false,
          observedReads: 1,
          workspaceReads: 1,
        },
      },
    }),
    resynchronize() {},
    onConnectionChange: () => () => {},
    onResourceChanged: () => () => {},
    request: () =>
      Promise.reject(
        Object.assign(new Error('Not found in this workspace'), { code: 'NOT_FOUND' }),
      ),
  };
  const ownedCache = createGatewayResourceCache({ transport });
  cache = ownedCache;
  owner = 'not-found-owner';
  const host = new FakeControllerHost();
  const reads = new WorkspaceReads(host);
  host.connect();
  t.after(async () => {
    host.disconnect();
    await ownedCache.dispose();
    cache = undefined;
    owner = 'first-owner';
  });

  await assert.rejects(
    reads.read('native.session.workspace.read', { sessionId: 's1', path: 'gone.md' }, () => {}),
    { code: 'NOT_FOUND', message: 'Not found in this workspace' },
  );
});

test(
  'a current read rereads a ready entry, showing its bytes, and fails once the file is gone',
  { timeout: 5000 },
  async (t) => {
    const replies: Array<{ resolve: (reply: unknown) => void; reject: (error: Error) => void }> =
      [];
    const transport: ResourceCacheTransport = {
      getConnection: () => ({
        id: 1,
        connected: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://retained.test' },
        capabilities: {
          httpBearerAuth: true,
          voiceInstructionFormatting: false,
          resourceChanges: {
            version: 1,
            epoch: 'retained',
            versionLists: false,
            observedReads: 1,
            workspaceReads: 1,
          },
        },
      }),
      resynchronize() {},
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      request: <T>() =>
        new Promise((resolve, reject) => {
          replies.push({ resolve: resolve as (reply: unknown) => void, reject });
        }) as Promise<ResourceReadResult<T>>,
    };
    const ownedCache = createGatewayResourceCache({ transport });
    cache = ownedCache;
    owner = 'retained-owner';
    const host = new FakeControllerHost();
    const reads = new WorkspaceReads(host);
    host.connect();
    t.after(async () => {
      host.disconnect();
      await ownedCache.dispose();
      cache = undefined;
      owner = 'first-owner';
    });
    const until = async (done: () => boolean) => {
      const end = Date.now() + 2000;
      while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    const method = 'native.session.workspace.read';
    const params = { sessionId: 's1', path: 'notes.md' };
    const query = resourceQuery<{ content: string }>(method, params, owner);

    const opened = reads.read<{ content: string }>(method, params, () => {});
    await until(() => replies.length === 1);
    replies[0]!.resolve({
      data: { content: 'saved' },
      resourceState: {
        epoch: 'retained',
        dependencies: query.dependencies.map((key) => ({ key, revision: 0 })),
      },
    });
    assert.deepEqual(await opened, { content: 'saved' });

    // The file is deleted, and its change notice has not arrived: the entry is still `ready`.
    // Another view still observes the file, so its entry stays clean and `ready`.
    const stopOther = ownedCache.observe(query, () => {});
    t.after(stopOther);
    assert.equal(ownedCache.read(query).status, 'ready');
    const shown: string[] = [];
    let settled = false;
    const reopened = reads.read<{ content: string }>(
      method,
      params,
      (row) => shown.push(row.content),
      { current: true },
    );
    void reopened.then(
      () => (settled = true),
      () => (settled = true),
    );
    await until(() => replies.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(replies.length, 2);
    assert.deepEqual(shown, ['saved'], 'the saved bytes stay on screen during the reread');
    assert.equal(settled, false, 'retained bytes are not a successful open');
    replies[1]!.reject(
      Object.assign(new Error('Not found in this workspace'), { code: 'NOT_FOUND' }),
    );
    await assert.rejects(reopened, { code: 'NOT_FOUND', message: 'Not found in this workspace' });
  },
);
