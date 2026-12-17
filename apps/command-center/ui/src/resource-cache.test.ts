import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { PendingDecision } from '@farmslot/protocol';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  type ResourceCacheConnection,
  type ResourceCacheTransport,
  resourceQuery,
  type ResourceStore,
} from '@farmslot/protocol/client-cache';

import { storedRun } from '../../../../packages/protocol/test/fixtures/run.js';

import { installFakeGateway } from './testing/fake-gateway.js';

// Unavailable persistent storage falls back to memory without prefetching.
let persistentStore = false;
let pendingStoreClose: Promise<void> | undefined;
let browserWorkerStops = 0;
mock.module('@farmslot/local-store/browser', {
  namedExports: {
    async createBrowserSqliteResourceStore(): Promise<ResourceStore> {
      const memory = createMemoryResourceStore();
      return {
        ...memory,
        persistent: persistentStore,
        async close() {
          await pendingStoreClose;
          await memory.close();
        },
        get deleted() {
          return memory.deleted;
        },
      };
    },
    closeBrowserResourceStores() {
      browserWorkerStops++;
    },
  },
});

test('a durable store prefetches pending gates and active runs from the shared observations', async (t) => {
  const fakeGateway = installFakeGateway(t, 'operator');
  fakeGateway.resourceEpoch = 'prefetch-epoch';
  const authPayload = (batchedContent: boolean) => ({
    ok: true,
    authMode: 'token',
    capabilities: {
      workspaceAccess: 'farm',
      ...(batchedContent ? { batchedContent: true } : {}),
      resourceChanges: {
        version: 1,
        epoch: fakeGateway.resourceEpoch,
        versionLists: false,
        observedReads: 1,
      },
    },
    principal: {
      id: 'operator',
      generation: 0,
      subjectKind: 'service',
      displayName: 'operator',
      roles: [{ role: 'admin', scope: { kind: 'global' } }],
    },
  });
  const stamp = (family: string) => ({
    epoch: fakeGateway.resourceEpoch,
    dependencies: [{ key: { family, scope: 'farm' }, revision: 0 }],
  });
  const activeRun = storedRun('active-run', { status: 'monitoring' });
  const gate = {
    id: 'gate-decision',
    type: 'engine_human_gate',
    slotId: 'slot',
    title: 'Ready',
    description: '',
    context: {},
    actions: [],
    createdAt: '2026-10-27T01:00:00.000Z',
    runMeta: { runId: 'gate-run' },
    payload: { kind: 'ready' },
  } as unknown as PendingDecision;
  const gateRun = storedRun('gate-run', { status: 'human-gating', decisions: [gate] });
  fakeGateway.responseForRequest = ({ method, params }) => {
    if (method === 'run.list')
      return {
        payload: { runs: [activeRun, gateRun], totalCount: 2 },
        resourceState: stamp('runs'),
      };
    if (method === 'decision.list')
      return { payload: { decisions: [gate] }, resourceState: stamp('decisions') };
    if (method === 'run.get')
      return {
        payload: { run: Reflect.get(params ?? {}, 'runId') === gateRun.id ? gateRun : activeRun },
        resourceState: {
          epoch: fakeGateway.resourceEpoch,
          dependencies: resourceQuery(method, params).dependencies.map((key) => ({
            key,
            revision: 0,
          })),
        },
      };
    if (method === 'config.projects') return { payload: { projects: [] } };
    if (method === 'pr.list') return { payload: { prs: [] } };
    if (method === 'workGraph.list') return { payload: { graphs: [] } };
    if (method === 'fleet.status') return undefined;
    return { payload: { items: [] } };
  };

  const { gateway } = await import('./gateway-client.js');
  const { initState } = await import('./state.js');
  const {
    createLazyContentPrefetch,
    disposeResourceCache,
    getResourceCache,
    initializeResourceCache,
    waitForContentPrefetchReady,
  } = await import('./resource-cache.js');
  fakeGateway.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };
  const drain = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const settle = async () => {
    await drain();
    await waitForContentPrefetchReady();
    await drain();
  };
  const prefetchReads = () =>
    fakeGateway.requests
      .filter(({ method }) => method === 'run.get')
      .map(({ params }) => Reflect.get(params as object, 'runId'));

  // A memory fallback never prefetches, even with the capability.
  fakeGateway.authPayload = authPayload(true);
  initState();
  await gateway.setAuthCredentials({ token: 'operator-secret' });
  gateway.connect();
  await settle();
  assert.equal(gateway.connectionState, 'connected');
  assert.ok(getResourceCache());
  assert.ok(fakeGateway.requests.some(({ method }) => method === 'decision.list'));
  assert.deepEqual(prefetchReads(), []);

  // Detail sync is independent of batched content; media prefetch still needs that capability.
  await disposeResourceCache();
  persistentStore = true;
  fakeGateway.authPayload = authPayload(false);
  initializeResourceCache();
  gateway.reconnect();
  await settle();
  assert.equal(gateway.connectionState, 'connected');
  assert.equal(await waitForContentPrefetchReady(), true);
  assert.deepEqual(prefetchReads(), ['gate-run', 'active-run']);

  // With the capability, the owner prefetches the pending gate first, then the active run.
  fakeGateway.requests.length = 0;
  fakeGateway.authPayload = authPayload(true);
  gateway.reconnect();
  await settle();
  assert.equal(gateway.connectionState, 'connected');
  assert.deepEqual(prefetchReads(), ['gate-run', 'active-run']);

  // Disposing the cache disposes its prefetcher: a new connection starts nothing more.
  await disposeResourceCache();
  gateway.reconnect();
  await settle();
  assert.deepEqual(prefetchReads(), ['gate-run', 'active-run']);

  initializeResourceCache();
  await settle();
  assert.ok(getResourceCache());
  let releaseClose!: () => void;
  pendingStoreClose = new Promise((resolve) => {
    releaseClose = resolve;
  });
  const stops = browserWorkerStops;
  const retiring = disposeResourceCache();
  await drain();
  assert.equal(
    browserWorkerStops,
    stops,
    'The browser worker must remain available until final store writes and close finish',
  );
  releaseClose();
  await retiring;
  pendingStoreClose = undefined;
  assert.equal(browserWorkerStops, stops + 1);

  // A failed first dynamic import clears itself so the next active sync retries and prefetches.
  const retryReads: string[] = [];
  const retryConnection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    foreground: true,
    authMode: 'none',
    scope: { gatewayUrl: 'ws://retry.test' },
    capabilities: {
      httpBearerAuth: true,
      voiceInstructionFormatting: false,
      workspaceAccess: 'farm',
      batchedContent: true,
      resourceChanges: {
        version: 1,
        epoch: 'retry-epoch',
        versionLists: false,
        observedReads: 1,
      },
    },
  };
  const retryTransport: ResourceCacheTransport = {
    getConnection: () => retryConnection,
    onConnectionChange: () => () => undefined,
    onResourceChanged: () => () => undefined,
    resynchronize() {},
    request<T>(method: string, params: unknown) {
      const runId =
        params && typeof params === 'object' ? String(Reflect.get(params, 'runId') ?? '') : '';
      retryReads.push(`${method}:${runId}`);
      return new Promise<T>(() => undefined);
    },
  };
  const retryCache = createGatewayResourceCache({
    store: createMemoryResourceStore(),
    transport: retryTransport,
  });
  let loadAttempts = 0;
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    const lazy = createLazyContentPrefetch(
      (readArtifact) => ({
        transport: retryTransport,
        request: async () => {
          throw new Error('unexpected rpc');
        },
        readArtifact,
      }),
      () => ({ cache: retryCache, active: true }),
      () => {
        loadAttempts += 1;
        if (loadAttempts === 1) return Promise.reject(new Error('transient chunk load failure'));
        return import('./content-prefetch.js');
      },
    );
    lazy.setTargets([{ runId: gateRun.id, gate: true }]);
    lazy.sync(retryCache, true);
    assert.equal(await lazy.ready(), false);
    assert.equal(loadAttempts, 1);
    assert.equal(lazy.loaded, false);
    assert.equal(lazy.loading, false);
    assert.deepEqual(retryReads, []);

    lazy.sync(retryCache, true);
    assert.equal(await lazy.ready(), true);
    await drain();
    assert.equal(loadAttempts, 2);
    assert.equal(lazy.loaded, true);
    assert.deepEqual(retryReads, ['run.get:gate-run']);
    lazy.sync(undefined, false);
  } finally {
    console.warn = originalWarn;
    await retryCache.dispose();
  }
});
