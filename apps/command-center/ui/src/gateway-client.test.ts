import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunGetResult } from '@farmslot/protocol';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  createResourceCacheTransport,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { installFakeGateway } from './testing/fake-gateway.js';
import { initializeDesktopConnection } from './desktop-connection.js';
import type { GatewayClient } from './gateway-client.js';
import {
  GATEWAY_PASSWORD_STORAGE_KEY,
  GATEWAY_SESSION_EXPIRY_STORAGE_KEY,
  GATEWAY_SIGNED_OUT_STORAGE_KEY,
  GATEWAY_TOKEN_STORAGE_KEY,
} from './gateway-url.js';

/** The module that signs an unsaved session out again loads on first use, so wait for the state. */
const authRequired = (client: GatewayClient) =>
  new Promise<void>((resolve) => {
    client.onConnectionChange((state) => {
      if (state === 'auth_required') resolve();
    });
  });

for (const [method, params] of [
  ['chat.sessions', {}],
  ['git.diff', { slotId: '', runId: 'retained', base: 'a'.repeat(40), head: 'b'.repeat(40) }],
  ['git.show', { slotId: '', runId: 'retained', ref: 'b'.repeat(40), path: 'src/file.ts' }],
] as const) {
  test(`${method} snapshots use ordinary RPC and preserve the cache reply contract`, async (t) => {
    const fake = installFakeGateway(t);
    const { GatewayClient, gateway } = await import('./gateway-client.js');
    const client = new GatewayClient('ws://localhost:1234/ws', { token: 'proof' });
    t.after(() => {
      client.disconnect();
      gateway.disconnect();
    });
    client.connect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const socket = fake.sockets.at(-1)!;
    const reading = client.requestResource<{ value: string }>(method, params);
    const request = fake.requests.at(-1)!;
    assert.equal(request.resourceRead, undefined);
    socket.response(request.id, { value: 'retained snapshot' });
    assert.deepEqual(await reading, {
      data: { value: 'retained snapshot' },
      resourceState: undefined,
    });
  });
}

test(
  'shared Sources reads survive slow receipt verification while ordinary reads still time out',
  { timeout: 4000 },
  async (t) => {
    const fake = installFakeGateway(t);
    const { GatewayClient, gateway } = await import('./gateway-client.js');
    const client = new GatewayClient('ws://localhost:1234/ws', { token: 'proof' });
    t.after(() => {
      client.disconnect();
      gateway.disconnect();
    });
    client.connect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const socket = fake.sockets.at(-1)!;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sources = client.requestResource('sources.status', {}).then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    const sourcesId = socket.sent.at(-1)!.id;
    const runs = assert.rejects(client.requestResource('run.list', {}), /timed out/);
    t.mock.timers.tick(31_000);
    const resourceState = { epoch: 'test', dependencies: [] };
    socket.response(sourcesId, { configured: true }, resourceState);
    await runs;
    assert.deepEqual(await sources, { value: { data: { configured: true }, resourceState } });
  },
);

test('opening and reading a slow conversation outlasts the ordinary deadline and stays bounded', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient('ws://localhost:1234/ws', { token: 'proof' });
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const socket = fake.sockets.at(-1)!;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const target = { sessionId: 'large', executionNodeId: 'remote' };
  const opened = client.conversations.subscribe(target);
  const openId = socket.sent.at(-1)!.id;
  const page = client.conversations.readPage!(target);
  const pageId = socket.sent.at(-1)!.id;
  const never = assert.rejects(
    client.conversations.subscribe(target),
    /native\.session\.subscribe timed out after 45000ms/,
  );
  // The gateway gives the session's node 30 s to answer.
  t.mock.timers.tick(31_000);
  const reply = { kind: 'terminal', reason: 'source-unavailable', subscriptionId: 'one' };
  socket.response(openId, reply);
  socket.response(pageId, { cursor: 3 }, { epoch: 'test', dependencies: [] });
  assert.deepEqual(await opened, reply);
  assert.deepEqual(await page, { cursor: 3 });
  t.mock.timers.tick(14_000);
  await never;
});

test('current run reads survive the measured 81-second gate inspection and remain bounded', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient('ws://localhost:1234/ws', { token: 'fixture' });
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const socket = fake.sockets.at(-1)!;
  const at = '2026-11-05T00:00:00.000Z';
  const reply: RunGetResult = {
    run: {
      id: 'gate-run',
      familyId: 'gate-run',
      lane: 'production',
      flowType: 'dev',
      status: 'human-gating',
      project: 'fixture',
      ticketOrPr: 'fixture',
      slotId: 'slot-1',
      branch: 'fixture',
      taskFile: 'tasks/fixture/TASK.md',
      createdAt: at,
      updatedAt: at,
      metrics: { nudgeCount: 0, runner: null, model: null },
      steps: [{ name: 'human-gate', status: 'running' }],
      engineState: { generation: 4 },
      decisions: [
        {
          id: 'gate-4',
          type: 'engine_human_gate',
          title: 'Ready',
          description: '',
          actions: [{ id: 'ready', label: 'Mark ready', style: 'primary' }],
          createdAt: at,
          payload: {
            kind: 'ready',
            prNumber: null,
            repo: null,
            branch: 'fixture',
            diffStat: { files: 1, additions: 1, deletions: 0 },
            workerReport: 'Complete',
            gateReadiness: {
              state: 'ready',
              identity: { runId: 'gate-run', generation: 4 },
              reasons: [],
            },
          },
        },
      ],
    },
  };
  const resourceState = {
    epoch: 'test',
    dependencies: [
      { key: { family: 'run', runId: 'gate-run' }, revision: 4 },
      { key: { family: 'runs', scope: 'farm' }, revision: 4 },
    ],
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let settled = false;
  const reading = client.requestResource<RunGetResult>('run.get', { runId: 'gate-run' }).then(
    (value) => {
      settled = true;
      return { value };
    },
    (error: Error) => {
      settled = true;
      return { error };
    },
  );
  const id = socket.sent.at(-1)!.id;
  // Actual production run.get completed in 81.331 seconds, after the UI's 15-second refusal.
  t.mock.timers.tick(81_332);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(settled, false, 'the current gate read must still be waiting for its server answer');
  socket.response(id, reply, resourceState);
  assert.deepEqual(await reading, { value: { data: reply, resourceState } });
  const unanswered = assert.rejects(
    client.requestResource('run.get', { runId: 'unanswered' }),
    /timed out after 120000ms/,
  );
  t.mock.timers.tick(120_001);
  await unanswered;
});

test(
  'shared run evidence reads keep their existing 60-second deadline',
  { timeout: 4000 },
  async (t) => {
    const fake = installFakeGateway(t);
    const { GatewayClient, gateway } = await import('./gateway-client.js');
    const client = new GatewayClient('ws://localhost:1234/ws', { token: 'proof' });
    t.after(() => {
      client.disconnect();
      gateway.disconnect();
    });
    client.connect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const socket = fake.sockets.at(-1)!;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let complete = false;
    const reading = client
      .requestResource('run.recipeRunsForRun', { runId: 'retained' })
      .then((value) => {
        complete = true;
        return value;
      });
    const id = socket.sent.at(-1)!.id;
    t.mock.timers.tick(59_000);
    await Promise.resolve();
    assert.equal(complete, false);
    socket.response(id, { recipeRuns: [], selectedRecipeRunId: null });
    assert.deepEqual(await reading, {
      data: { recipeRuns: [], selectedRecipeRunId: null },
      resourceState: undefined,
    });
    const timedOut = assert.rejects(
      client.requestResource('run.recipeRunsForRun', { runId: 'slow' }),
      /60000ms/,
    );
    t.mock.timers.tick(60_000);
    await timedOut;
  },
);

for (const code of ['TIMEOUT', 'AUTH_FAILED']) {
  test(`browser reconnect ${code} ${code === 'TIMEOUT' ? 'preserves' : 'deletes'} cached observations`, async (t) => {
    const fake = installFakeGateway(t);
    fake.authPayload = {
      ok: true,
      authMode: 'token',
      principal: { id: 'operator', generation: 0, subjectKind: 'service', roles: [] },
      capabilities: {
        workspaceAccess: 'farm',
        resourceChanges: { version: 1, epoch: 'test', versionLists: false },
      },
    };
    const { GatewayClient, gateway } = await import('./gateway-client.js');
    const client = new GatewayClient('ws://localhost:1234/ws', { token: 'proof' });
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    client.connect();
    await settle();
    const store = createMemoryResourceStore();
    const cache = createGatewayResourceCache({
      store,
      transport: createResourceCacheTransport(client, () => ({
        id: client.connectionEpoch,
        connected: client.connectionState === 'connected',
        gatewayUrl: client.gatewayUrl,
        authentication: client.authenticatedConnection,
      })),
    });
    t.after(async () => {
      await cache.dispose();
      client.disconnect();
      gateway.disconnect();
    });
    const query = { ...resourceQuery<{ value: string }>('sources.status'), persisted: true };
    const done = cache.retry(query);
    await settle();
    let socket = fake.sockets.at(-1)!;
    socket.response(
      socket.sent.at(-1)!.id,
      { value: 'cached' },
      { epoch: 'test', dependencies: [{ key: { family: 'sources', scope: 'farm' }, revision: 0 }] },
    );
    assert.equal((await done).status, 'ready');
    fake.holdAuth = true;
    client.reconnect();
    await settle();
    socket = fake.sockets.at(-1)!;
    socket.failure(socket.sent.at(-1)!.id, { code, message: code });
    await settle();
    const state = await cache.retry(query);
    assert.equal(store.deleted, code === 'AUTH_FAILED');
    assert.equal(state.data?.value, code === 'TIMEOUT' ? 'cached' : undefined);
    if (code === 'TIMEOUT') assert.equal(state.status, 'stale');
  });
}

for (const refreshResult of ['session-ended', 'roles', 'workspace-access', 'generation'] as const) {
  test(`a foreground refresh with ${refreshResult} clears the previous authority's cache`, async (t) => {
    const fake = installFakeGateway(t);
    const { GatewayClient, gateway } = await import('./gateway-client.js');
    const { CommandCenterPersonSessionStorage } = await import('./person-session-storage.js');
    const now = Date.now();
    const grant = {
      session: {
        id: 'a'.repeat(32),
        principalId: 'person-cache',
        principalGeneration: 0,
        deviceName: 'Browser',
        deviceKind: 'command-center' as const,
        createdAt: new Date(now).toISOString(),
        lastRefreshedAt: new Date(now).toISOString(),
        refreshExpiresAt: new Date(now + 86400_000).toISOString(),
        revokedAt: null,
      },
      refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
      accessToken: `fsa_${'a'.repeat(32)}_${'s'.repeat(43)}`,
      accessExpiresAt: new Date(now + 3600_000).toISOString(),
    };
    const url = 'ws://localhost:1234/ws';
    await new CommandCenterPersonSessionStorage([url]).save({
      session: grant.session,
      refreshToken: grant.refreshToken,
    });
    const authentication = {
      ok: true,
      authMode: 'token',
      principal: {
        id: 'person-cache',
        generation: 0,
        subjectKind: 'person',
        displayName: 'Person',
        roles: [],
      },
      capabilities: {
        workspaceAccess: 'farm',
        resourceChanges: { version: 1, epoch: 'test', versionLists: false },
      },
    };
    fake.authPayload = authentication;
    const client = new GatewayClient(url);
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    client.connect();
    await settle();
    const socket = fake.sockets.at(-1)!;
    assert.equal(socket.sent.at(-1)!.method, 'auth.session.refresh');
    socket.response(socket.sent.at(-1)!.id, grant);
    await settle();
    assert.equal(client.connectionState, 'connected');
    const store = createMemoryResourceStore();
    const cache = createGatewayResourceCache({
      store,
      transport: createResourceCacheTransport(client, () => ({
        id: client.resourceConnectionId,
        connected: client.connectionState === 'connected',
        gatewayUrl: url,
        authentication: client.authenticatedConnection,
      })),
    });
    t.after(async () => {
      await cache.dispose();
      client.disconnect();
      gateway.disconnect();
    });
    const query = { ...resourceQuery<{ private: string }>('sources.status'), persisted: true };
    const first = cache.retry(query);
    await settle();
    socket.response(
      socket.sent.at(-1)!.id,
      { private: 'old principal' },
      { epoch: 'test', dependencies: [{ key: { family: 'sources', scope: 'farm' }, revision: 0 }] },
    );
    assert.equal((await first).status, 'ready');
    const refused = cache.retry(query);
    const socketId = client.resourceConnectionId;
    await settle();
    socket.failure(socket.sent.at(-1)!.id, {
      code: 'AUTH_SESSION_ENDED',
      message: 'Refresh required',
    });
    await settle();
    assert.equal(socket.sent.at(-1)!.method, 'auth.session.refresh');
    if (refreshResult === 'session-ended') {
      socket.failure(socket.sent.at(-1)!.id, {
        code: 'AUTH_SESSION_ENDED',
        message: 'Session revoked',
      });
    } else {
      fake.authPayload = {
        ...authentication,
        principal: {
          ...authentication.principal,
          generation: refreshResult === 'generation' ? 1 : 0,
          roles: refreshResult === 'roles' ? [{ role: 'operator', scope: { kind: 'global' } }] : [],
        },
        capabilities: {
          ...authentication.capabilities,
          workspaceAccess: refreshResult === 'workspace-access' ? 'native' : 'farm',
        },
      };
      socket.response(socket.sent.at(-1)!.id, grant);
      await settle();
      assert.equal(
        client.resourceConnectionId,
        socketId,
        'Authentication refreshed on the same socket',
      );
      assert.equal(fake.sockets.at(-1), socket);
      assert(store.deleted, 'The refresh must notify the cache before the retried read replies');
      assert.equal(cache.read(query).data, undefined);
      socket.response(
        socket.sent.at(-1)!.id,
        { private: 'current authority' },
        {
          epoch: 'test',
          dependencies: [{ key: { family: 'sources', scope: 'farm' }, revision: 0 }],
        },
      );
    }
    await refused;
    if (refreshResult === 'session-ended') {
      await cache.retry(query);
      assert.equal(client.resourceConnectionReason, 'session-ended');
      assert.equal(client.authenticatedConnection, undefined);
      assert.equal(cache.read(query).data, undefined);
    }
    assert(store.deleted);
  });
}

test('resource reads retain frame stamps, ordinary reads retain payloads and abort drops late replies', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  await client.setAuthCredentials({ token: 'resource-test' });
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;
  const socket = fake.sockets.at(-1)!;
  const stamp = {
    epoch: 'test',
    dependencies: [{ key: { family: 'sources', scope: 'farm' }, revision: 2 }],
  };
  const resource = client.requestResource('sources.status', {});
  socket.response(socket.sent.at(-1)!.id, { revision: 2 }, stamp);
  assert.deepEqual(await resource, { data: { revision: 2 }, resourceState: stamp });
  const ordinary = client.request('sources.status');
  socket.response(socket.sent.at(-1)!.id, { revision: 2 }, stamp);
  assert.deepEqual(await ordinary, { revision: 2 });
  const controller = new AbortController();
  const pending = assert.rejects(
    client.requestResource('sources.status', {}, controller.signal),
    /aborted/,
  );
  const id = socket.sent.at(-1)!.id;
  controller.abort();
  socket.response(id, { revision: 1 }, stamp);
  await pending;
  const before = socket.sent.length;
  await assert.rejects(client.requestResource('sources.status', {}, controller.signal), /aborted/);
  assert.equal(socket.sent.length, before);
});

test('sign-out disconnects, rejects pending work, survives refresh and allows deliberate login', async (t) => {
  const fakeGateway = installFakeGateway(t, 'operator');
  const { store } = fakeGateway;
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  let client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((s) => {
      if (s === 'connected') resolve();
    }),
  );
  await client.setAuthCredentials({ token: 'first-device-secret' });
  client.connect();
  await connected;
  assert.equal(client.authenticatedPrincipalId, 'operator');
  const originalExpiry = store.get(GATEWAY_SESSION_EXPIRY_STORAGE_KEY);
  assert.equal(originalExpiry, undefined);
  // Reload/browser restart creates a fresh client from durable storage.
  client.disconnect();
  client = new GatewayClient();
  client.connect();
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await flush();
  assert.equal(client.connectionState, 'connected');
  assert.equal(fakeGateway.tokens.at(-1), 'first-device-secret');
  assert.equal(store.get(GATEWAY_SESSION_EXPIRY_STORAGE_KEY), originalExpiry);
  // A gateway deploy can interrupt auth.connect itself, not just an established socket.
  fakeGateway.holdAuth = true;
  fakeGateway.restart();
  client.reconnect();
  await flush();
  assert.equal(client.connectionState, 'connecting');
  fakeGateway.restart();
  await flush();
  fakeGateway.holdAuth = false;
  client.reconnect();
  await flush();
  assert.equal(client.connectionState, 'connected');
  assert.equal(client.authenticatedPrincipalId, 'operator');
  assert.equal(fakeGateway.tokens.at(-1), 'first-device-secret');
  assert.equal(store.get(GATEWAY_SESSION_EXPIRY_STORAGE_KEY), originalExpiry);
  const socketCountBeforeSignOut = fakeGateway.sockets.length;
  const pending = assert.rejects(client.request('pending.work'), /Signed out/);
  await client.signOut();
  await pending;
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authenticatedPrincipalId, null);
  assert.equal(client.workspaceAccess, 'none');
  assert.equal(fakeGateway.sockets[0].readyState, 3);
  assert.equal(store.has(GATEWAY_TOKEN_STORAGE_KEY), false);
  assert.equal(store.has(GATEWAY_SESSION_EXPIRY_STORAGE_KEY), false);
  assert.equal(store.get(GATEWAY_SIGNED_OUT_STORAGE_KEY), 'true');
  client.connect();
  client.reconnect();
  assert.equal(fakeGateway.sockets.length, socketCountBeforeSignOut);
  const refreshed = new GatewayClient();
  t.after(() => refreshed.disconnect());
  refreshed.connect();
  assert.equal(refreshed.connectionState, 'auth_required');
  assert.equal(fakeGateway.sockets.length, socketCountBeforeSignOut);
  await refreshed.setAuthCredentials({ token: 'replacement-device-secret' });
  const reconnected = new Promise<void>((resolve) =>
    refreshed.onConnectionChange((s) => {
      if (s === 'connected') resolve();
    }),
  );
  refreshed.connect();
  await reconnected;
  assert.equal(refreshed.authenticatedPrincipalId, 'operator');
  const validExpiry = store.get(GATEWAY_SESSION_EXPIRY_STORAGE_KEY)!;
  store.set(GATEWAY_SESSION_EXPIRY_STORAGE_KEY, String(Date.now() - 1));
  const expired = new GatewayClient();
  t.after(() => expired.disconnect());
  expired.connect();
  await flush();
  assert.equal(expired.connectionState, 'connected');
  assert.equal(store.get(GATEWAY_TOKEN_STORAGE_KEY), 'replacement-device-secret');
  store.set(GATEWAY_SESSION_EXPIRY_STORAGE_KEY, validExpiry);
  // Desktop secure-store failure must leave the authenticated session intact.
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      farmslotDesktop: {
        loadConnection: async () => ({ url: 'ws://localhost:1234/ws', token: 'desktop-secret' }),
        saveConnection: async () => {
          throw new Error('Keychain unavailable');
        },
      },
    }),
  });
  await initializeDesktopConnection();
  await assert.rejects(refreshed.signOut(), /Keychain unavailable/);
  assert.equal(refreshed.connectionState, 'connected');
  assert.equal(refreshed.authenticatedPrincipalId, 'operator');
  const desktopSaves: Array<{ token?: string; rememberMe?: boolean; url: string }> = [];
  window.farmslotDesktop!.loadConnection = async () => ({
    url: 'ws://localhost:1234/ws',
    token: 'new-settings-secret',
    rememberMe: true,
  });
  window.farmslotDesktop!.saveConnection = async (value) => {
    desktopSaves.push(value);
  };
  await initializeDesktopConnection();
  store.set(GATEWAY_SIGNED_OUT_STORAGE_KEY, 'true');
  const desktopLogin = new GatewayClient();
  t.after(() => desktopLogin.disconnect());
  const desktopConnected = new Promise<void>((resolve) =>
    desktopLogin.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  desktopLogin.connect();
  await desktopConnected;
  assert.equal(desktopLogin.authenticatedPrincipalId, 'operator');
  await desktopLogin.signOut();
  assert.deepEqual(desktopSaves.at(-1), { url: 'ws://localhost:1234/ws', rememberMe: true });
});

test('browser device-session writes are scoped, verified and refuse stale profile writers', async (t) => {
  const { CommandCenterPersonSessionStorage } = await import('./person-session-storage.js');
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const first = new CommandCenterPersonSessionStorage(['ws://one/ws']);
  const stale = new CommandCenterPersonSessionStorage(['ws://one/ws']);
  const second = new CommandCenterPersonSessionStorage(['ws://two/ws']);
  const auth = {
    refreshToken: `fsr_${'a'.repeat(32)}_${'b'.repeat(43)}`,
    session: {
      id: 'a'.repeat(32),
      principalId: 'person',
      principalGeneration: 0,
      deviceName: 'Browser',
      deviceKind: 'command-center' as const,
      createdAt: '2026-10-16T00:00:00.000Z',
      lastRefreshedAt: '2026-10-16T00:00:00.000Z',
      refreshExpiresAt: '2026-11-15T00:00:00.000Z',
      revokedAt: null,
    },
  };
  first.beginValidation();
  await first.save(auth);
  assert.equal(values.size, 0);
  await first.commit();
  assert.equal(first.required, true);
  assert.deepEqual(await first.load(), auth);
  assert.equal(await second.load(), null);
  await assert.rejects(stale.save(null), /sign-in changed/);
  const tabA = new CommandCenterPersonSessionStorage(['ws://one/ws']);
  const tabB = new CommandCenterPersonSessionStorage(['ws://one/ws']);
  const refreshed = {
    ...auth,
    session: {
      ...auth.session,
      lastRefreshedAt: '2026-10-17T00:00:00.000Z',
      refreshExpiresAt: '2026-11-16T00:00:00.000Z',
    },
  };
  await tabB.save(refreshed);
  assert.deepEqual(await tabA.load(), refreshed);
  await first.save(auth); // A late response may not move the same authority's metadata backwards.
  assert.deepEqual(await tabB.load(), refreshed);
  await tabA.save(null);
  await assert.rejects(tabB.save(refreshed), /sign-in changed/);
  assert.equal(new CommandCenterPersonSessionStorage(['ws://one/ws']).required, true);
  assert.equal(await new CommandCenterPersonSessionStorage(['ws://one/ws']).load(), null);
});

test('one-use hosted invitations are distinct from stored bearer credentials', async () => {
  const { parseHostedGatewayConnection } = await import('./gateway-url.js');
  const payload = Buffer.from(
    JSON.stringify({ v: 1, gateways: ['ws://localhost:7777/ws'], code: 'one-use-code' }),
  ).toString('base64url');
  const hosted = parseHostedGatewayConnection(`#fleet?connect=${payload}`);
  assert.equal(hosted.code, 'one-use-code');
  assert.equal(hosted.token, undefined);
  assert.equal(hosted.password, undefined);
});

test('a request the gateway never answers rejects as a typed timeout', async (t) => {
  installFakeGateway(t);
  const { GatewayClient } = await import('./gateway-client.js');
  const { GatewayRequestTimeoutError } = await import('./gateway-request-timeout.js');
  const client = new GatewayClient();
  t.after(() => client.disconnect());
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((s) => {
      if (s === 'connected') resolve();
    }),
  );
  await client.setAuthCredentials({ token: 'timeout-device-secret' });
  client.connect();
  await connected;
  await assert.rejects(
    client.request('run.get', { runId: 'run-a' }, 20),
    (error: unknown) =>
      error instanceof GatewayRequestTimeoutError &&
      error.message === 'Request run.get timed out after 20ms',
  );
});

test('a pending judgment waits past the ordinary deadline for the server result', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => client.disconnect());
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  await client.setAuthCredentials({ token: 'pending-judgment-fixture' });
  client.connect();
  await connected;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const request = client.request(
    'run.reviewVisualClaim',
    { runId: 'fixture-run' },
    { timeout: null },
  );
  void request.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  t.mock.timers.tick(20_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, 'the server is still refreshing the package');
  fake.respond('run.reviewVisualClaim', { receipt: 'saved-once' });
  assert.deepEqual(await request, { receipt: 'saved-once' });
  const interrupted = assert.rejects(
    client.request('pending.work', {}, { timeout: null }),
    /disconnected/i,
  );
  client.disconnect();
  await interrupted;
});

test('a refused request carries its typed error details', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, GatewayRequestError, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  await client.setAuthCredentials({ token: 'details-test' });
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;
  const socket = fake.sockets.at(-1)!;
  const write = client.request('fs.write', { slotId: 'slot', path: 'a.ts', content: '' });
  const details = { reason: 'run', currentRunId: 'run-2' };
  socket.failure(socket.sent.at(-1)!.id, { code: 'FS_CONFLICT', message: 'moved', details });
  const error = await write.then(
    () => assert.fail('the write was refused'),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof GatewayRequestError);
  assert.equal(error.code, 'FS_CONFLICT');
  assert.deepEqual(error.details, details);
});

test('an authentication timeout retries automatically without requiring another sign-in', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient('ws://localhost:1234/ws', { token: 'fixture' });
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  fake.holdAuth = true;
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const socket = fake.sockets.at(-1)!;
  socket.failure(socket.sent.at(-1)!.id, { code: 'TIMEOUT', message: 'Gateway timed out' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    client.connectionState,
    'disconnected',
    'a network timeout must not become an auth refusal',
  );
  fake.holdAuth = false;
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(client.connectionState, 'connected');
  assert.equal(fake.sockets.length, 2);
});

test('browser focus, online, pageshow and visible events recover the current client without a page reload', async (t) => {
  const fake = installFakeGateway(t);
  const focusTarget = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: focusTarget });
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient('ws://localhost:1234/ws', { token: 'fixture' });
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  client.connect();
  await settle();
  for (const signal of ['focus', 'online', 'pageshow', 'visibilitychange']) {
    t.mock.timers.tick(1001);
    fake.restart();
    assert.equal(client.connectionState, 'disconnected');
    const before = fake.sockets.length;
    (signal === 'visibilitychange' ? document : focusTarget).dispatchEvent(new Event(signal));
    await settle();
    assert.equal(client.connectionState, 'connected');
    assert.equal(fake.sockets.length, before + 1);
  }
  await client.signOut();
  const before = fake.sockets.length;
  focusTarget.dispatchEvent(new Event('pageshow'));
  focusTarget.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(fake.sockets.length, before, 'wake never bypasses sign-out');
});

test('saved person-session auth prep overlaps with WebSocket open before sending auth.connect', async (t) => {
  const fake = installFakeGateway(t);
  const { CommandCenterPersonSessionStorage } = await import('./person-session-storage.js');
  const now = Date.now();
  const url = 'ws://localhost:1234/ws';
  const grant = {
    session: {
      id: 'c'.repeat(32),
      principalId: 'person-parallel',
      principalGeneration: 0,
      deviceName: 'Browser',
      deviceKind: 'command-center' as const,
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
    refreshToken: `fsr_${'c'.repeat(32)}_${'r'.repeat(43)}`,
    accessToken: `fsa_${'c'.repeat(32)}_${'s'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3_600_000).toISOString(),
  };
  await new CommandCenterPersonSessionStorage([url]).save({
    session: grant.session,
    refreshToken: grant.refreshToken,
  });

  // Intercept WebSocket to delay `open` while checking that storage/restore starts immediately.
  const NativeFakeSocket = globalThis.WebSocket;
  let openNow: (() => void) | null = null;
  let restoreStartedBeforeOpen = false;
  class DelayedOpenSocket extends EventTarget {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    binaryType = 'arraybuffer';
    sent: Array<{ id: string; method: string; params?: unknown }> = [];
    constructor(readonly socketUrl: string) {
      super();
      openNow = () => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      };
    }
    send(text: string) {
      assert.equal(this.readyState, 1, 'no auth frame may be written before open');
      const frame = JSON.parse(text) as { id: string; method: string; params?: unknown };
      this.sent.push(frame);
      if (frame.method === 'auth.session.refresh') {
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent('message', {
              data: JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: grant }),
            }),
          ),
        );
      } else if (frame.method === 'auth.connect') {
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent('message', {
              data: JSON.stringify({
                type: 'res',
                id: frame.id,
                ok: true,
                payload: {
                  ok: true,
                  authMode: 'token',
                  principal: {
                    id: 'person-parallel',
                    generation: 0,
                    subjectKind: 'person',
                    displayName: 'Parallel',
                    roles: [],
                  },
                  capabilities: { workspaceAccess: 'farm' },
                },
              }),
            }),
          ),
        );
      }
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  const origLoad = CommandCenterPersonSessionStorage.prototype.load;
  t.mock.method(
    CommandCenterPersonSessionStorage.prototype,
    'load',
    async function (this: InstanceType<typeof CommandCenterPersonSessionStorage>) {
      if (openNow && !restoreStartedBeforeOpen) restoreStartedBeforeOpen = true;
      return origLoad.call(this);
    },
  );
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: DelayedOpenSocket });
  t.after(() => {
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: NativeFakeSocket });
  });
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient(url);
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  client.connect();
  await settle();
  assert.equal(restoreStartedBeforeOpen, true, 'person session restore ran while WS was opening');
  assert.equal(client.connectionState, 'connecting');
  openNow!();
  await settle();
  await settle();
  assert.equal(client.connectionState, 'connected');
  assert.equal(client.authenticatedPrincipalId, 'person-parallel');
  assert.ok(fake);
});

test('key-bound person session without WebCrypto transitions directly to auth_required while CONNECTING', async (t) => {
  installFakeGateway(t);
  const { CommandCenterPersonSessionStorage } = await import('./person-session-storage.js');
  const now = Date.now();
  const url = 'ws://localhost:1234/ws';
  const grant = {
    session: {
      id: 'd'.repeat(32),
      principalId: 'person-bound-no-crypto',
      principalGeneration: 0,
      deviceName: 'Browser',
      deviceKind: 'command-center' as const,
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
      keyBound: true,
    },
    refreshToken: `fsr_${'d'.repeat(32)}_${'r'.repeat(43)}`,
  };
  await new CommandCenterPersonSessionStorage([url]).save(grant);

  const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const origWs = globalThis.WebSocket;
  let socketCount = 0;
  class NeverOpensSocket extends EventTarget {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    binaryType = 'arraybuffer';
    constructor() {
      super();
      socketCount++;
    }
    send() {}
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: NeverOpensSocket });
  t.after(() => {
    if (origCrypto) Object.defineProperty(globalThis, 'crypto', origCrypto);
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: origWs });
  });
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient(url);
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  client.connect();
  await settle();
  await settle();
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'AUTH_DPOP_UNAVAILABLE');
  assert.equal(client.recoveryEnabled, false);
  assert.equal(socketCount, 1, 'terminal AUTH_DPOP_UNAVAILABLE never retries');
});

test('verified implicit sign-in persists its selected endpoint for later UI restarts', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  await client.setAuthCredentials({ token: 'fixture-device-secret' });
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(client.connectionState, 'connected');
  assert.equal(fake.store.get('farmslot.gateway.url'), client.gatewayUrl);
  assert.equal(fake.store.get('farmslot.gateway.candidates'), JSON.stringify([client.gatewayUrl]));
});

test('sign-in field: a typed password becomes a device session and is never stored', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  fake.holdAuth = true;
  client.connect();
  await flush();
  const hint = { passwordEnabled: true, passwordRequiresUsername: true, pairingEnabled: true };
  const first = fake.sockets.at(-1)!;
  first.failure(first.sent.at(-1)!.id, {
    code: 'AUTH_FAILED',
    message: 'Gateway authentication failed: token_missing.',
    details: { signIn: hint },
  });
  await flush();
  assert.equal(client.connectionState, 'auth_required');
  assert.deepEqual(client.signInMethods, hint);

  const sessionId = 'a'.repeat(32);
  const now = new Date(Date.now() - (Date.now() % 1000)).toISOString();
  const session = {
    id: sessionId,
    principalId: 'second-person',
    principalGeneration: 0,
    deviceName: 'Command Center browser',
    deviceKind: 'command-center',
    createdAt: now,
    lastRefreshedAt: now,
    refreshExpiresAt: new Date(Date.parse(now) + 86_400_000).toISOString(),
    revokedAt: null,
  };
  const accessToken = `fsa_${'b'.repeat(32)}_${'c'.repeat(43)}`;
  fake.responseForRequest = (request) =>
    request.method === 'auth.session.exchange'
      ? {
          payload: {
            session,
            refreshToken: `fsr_${sessionId}_${'d'.repeat(43)}`,
            accessToken,
            accessExpiresAt: new Date(Date.parse(now) + 3_600_000).toISOString(),
          },
        }
      : undefined;
  fake.authPayload = {
    ok: true,
    capabilities: { workspaceAccess: 'farm' },
    principal: {
      id: 'second-person',
      subjectKind: 'person',
      displayName: 'Second',
      roles: [{ role: 'operator', scope: { kind: 'global' } }],
    },
  };
  fake.holdAuth = false;
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  await client.signIn(' typed password value', 'second-person');
  client.connect();
  await connected;
  const exchange = fake.requests.find((request) => request.method === 'auth.session.exchange');
  assert.deepEqual(exchange?.params, {
    password: ' typed password value',
    principalId: 'second-person',
    deviceName: 'Command Center browser',
    deviceKind: 'command-center',
  });
  assert.equal(fake.tokens.at(-1), accessToken);
  assert.equal(client.authenticatedPrincipalId, 'second-person');
  const persisted = [...fake.store.values()].join('\n') + document.cookie;
  assert.ok(!persisted.includes('typed password value'));
  assert.ok(persisted.includes(`fsr_${sessionId}_${'d'.repeat(43)}`));
});

test('sign-in field: a code-shaped secret is only ever sent as a pairing code', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const codeShaped = 'A'.repeat(32);
  fake.responseForRequest = () => undefined;
  await client.signIn(codeShaped, 'second-person');
  client.connect();
  await flush();
  const socket = fake.sockets.at(-1)!;
  const pairing = fake.requests.at(-1)!;
  assert.deepEqual(pairing.params, {
    code: codeShaped,
    deviceName: 'Command Center browser',
    deviceKind: 'command-center',
  });
  socket.failure(pairing.id, { code: 'PAIRING_FAILED', message: 'Pairing code is invalid' });
  await flush();
  assert.equal(
    fake.requests.filter((request) => request.method === 'auth.session.exchange').length,
    1,
  );
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'PAIRING_FAILED');
  assert.equal(fake.sockets.length, 1, 'a refused sign-in does not reconnect');
});

test('sign-in field: a password is never sent to a plain ws:// LAN gateway', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient('ws://192.168.128.61:7777/ws');
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await client.signIn('typed password value');
  client.connect();
  await flush();
  await flush();
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'AUTH_TRANSPORT_INSECURE');
  assert.equal(
    fake.requests.some((request) => request.method === 'auth.session.exchange'),
    false,
  );
});

test('saved sessions recover after temporary AUTH_RATE_LIMITED while explicit sign-in stops and shows it', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const { CommandCenterPersonSessionStorage } = await import('./person-session-storage.js');
  const now = Date.now();
  const grant = {
    session: {
      id: 'b'.repeat(32),
      principalId: 'person-rate',
      principalGeneration: 0,
      deviceName: 'Browser',
      deviceKind: 'command-center' as const,
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86400_000).toISOString(),
      revokedAt: null,
    },
    refreshToken: `fsr_${'b'.repeat(32)}_${'r'.repeat(43)}`,
    accessToken: `fsa_${'b'.repeat(32)}_${'s'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
  };
  const url = 'ws://localhost:1234/ws';
  await new CommandCenterPersonSessionStorage([url]).save({
    session: grant.session,
    refreshToken: grant.refreshToken,
  });
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    principal: {
      id: 'person-rate',
      generation: 0,
      subjectKind: 'person',
      displayName: 'Person',
      roles: [],
    },
    capabilities: { workspaceAccess: 'farm' },
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const savedClient = new GatewayClient(url);
  t.after(() => {
    savedClient.disconnect();
    gateway.disconnect();
  });
  savedClient.connect();
  await flush();
  const firstSocket = fake.sockets.at(-1)!;
  assert.equal(firstSocket.sent.at(-1)!.method, 'auth.session.refresh');
  firstSocket.failure(firstSocket.sent.at(-1)!.id, {
    code: 'AUTH_RATE_LIMITED',
    message: 'Too many sign-in attempts. Try again shortly.',
  });
  await flush();
  assert.equal(
    savedClient.connectionState,
    'disconnected',
    'saved-session rate limit must stay recoverable instead of entering auth_required',
  );
  assert.equal(savedClient.recoveryEnabled, true);
  t.mock.timers.tick(1000);
  await flush();
  const retrySocket = fake.sockets.at(-1)!;
  assert.notEqual(retrySocket, firstSocket);
  assert.equal(retrySocket.sent.at(-1)!.method, 'auth.session.refresh');
  retrySocket.response(retrySocket.sent.at(-1)!.id, grant);
  await flush();
  assert.equal(savedClient.connectionState, 'connected');

  // Explicit one-shot sign-in submission receiving AUTH_RATE_LIMITED stops and surfaces the error.
  const formClient = new GatewayClient('ws://localhost:5678/ws');
  t.after(() => formClient.disconnect());
  await formClient.signIn('wrong typed password');
  formClient.connect();
  await flush();
  const formSocket = fake.sockets.at(-1)!;
  const exchange = formSocket.sent.at(-1)!;
  assert.equal(exchange.method, 'auth.session.exchange');
  formSocket.failure(exchange.id, {
    code: 'AUTH_RATE_LIMITED',
    message: 'Too many sign-in attempts. Try again shortly.',
  });
  await flush();
  assert.equal(formClient.connectionState, 'auth_required');
  assert.equal(formClient.authError?.code, 'AUTH_RATE_LIMITED');
  assert.equal(formClient.recoveryEnabled, false);
});

test('explicit typed sign-in surfaces INVALID_PARAMS instead of falling back to anonymous auth, while TIMEOUT stays recoverable', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient('ws://localhost:1234/ws');
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  await client.signIn('typed password value');
  client.connect();
  await flush();
  const firstSocket = fake.sockets.at(-1)!;
  const firstExchange = firstSocket.sent.at(-1)!;
  assert.equal(firstExchange.method, 'auth.session.exchange');
  firstSocket.failure(firstExchange.id, {
    code: 'INVALID_PARAMS',
    message: 'Provide the required sign-in or device fields.',
  });
  await flush();
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'INVALID_PARAMS');
  assert.equal(client.authError?.message, 'Provide the required sign-in or device fields.');
  const socketsAfterRefusal = fake.sockets.length;
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(
    fake.sockets.length,
    socketsAfterRefusal,
    'definitive INVALID_PARAMS must not reconnect and overwrite the refusal with token_missing',
  );

  // A submitted sign-in that times out or loses its socket mid-exchange is consumed once and
  // never replayed automatically on reconnect; the user must explicitly retry.
  const retryClient = new GatewayClient('ws://localhost:1234/ws');
  t.after(() => retryClient.disconnect());
  await retryClient.signIn('typed password value');
  retryClient.connect();
  await flush();
  const timeoutSocket = fake.sockets.at(-1)!;
  const timeoutExchange = timeoutSocket.sent.at(-1)!;
  assert.equal(timeoutExchange.method, 'auth.session.exchange');
  timeoutSocket.failure(timeoutExchange.id, {
    code: 'TIMEOUT',
    message: 'Gateway timed out',
  });
  await flush();
  assert.equal(retryClient.connectionState, 'auth_required');
  assert.equal(retryClient.recoveryEnabled, false);
  const socketsAfterTimeout = fake.sockets.length;
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(
    fake.sockets.length,
    socketsAfterTimeout,
    'timed-out password submission must not automatically reconnect and replay auth.session.exchange',
  );

  // Mid-exchange socket disconnect must likewise never replay a submitted password or pairing code.
  const droppedClient = new GatewayClient('ws://localhost:1234/ws');
  t.after(() => droppedClient.disconnect());
  await droppedClient.signIn('mid-exchange password');
  droppedClient.connect();
  await flush();
  const droppedSocket = fake.sockets.at(-1)!;
  assert.equal(droppedSocket.sent.at(-1)!.method, 'auth.session.exchange');
  fake.restart();
  await flush();
  assert.equal(droppedClient.connectionState, 'auth_required');
  assert.equal(droppedClient.authError?.code, 'AUTH_REQUIRED');
  assert.equal(droppedClient.recoveryEnabled, false);
  const socketsAfterDrop = fake.sockets.length;
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(
    fake.sockets.length,
    socketsAfterDrop,
    'disconnect mid-exchange must never replay the submitted sign-in on reconnect',
  );
});

test('a pending password submission is bound to its target gateway URL and never sent after candidate failover', async (t) => {
  const fake = installFakeGateway(t);
  fake.store.set(
    'farmslot.gateway.candidates',
    JSON.stringify(['ws://localhost:1234/ws', 'ws://127.0.0.1:5678/ws']),
  );
  fake.store.set('farmslot.gateway.url', 'ws://localhost:1234/ws');
  fake.store.set('farmslot.gateway.source', 'stored');
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(client.gatewayUrl, 'ws://localhost:1234/ws');
  await client.signIn('target-bound password');
  client.connect();
  const primarySocket = fake.sockets.at(-1)!;
  // Primary closes before opening (before authenticate() consumes pendingSignIn), triggering
  // candidate failover to the secondary URL.
  fake.restart();
  await flush();
  assert.equal(client.gatewayUrl, 'ws://127.0.0.1:5678/ws');

  t.mock.timers.tick(2000);
  await flush();
  const secondarySocket = fake.sockets.at(-1)!;
  assert.notEqual(secondarySocket, primarySocket);
  assert.equal(
    secondarySocket.sent.some((request) => request.method === 'auth.session.exchange'),
    false,
    'password must never be sent to a different gateway endpoint after failover',
  );
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'AUTH_REQUIRED');
});

test('desktop setup passwords always route through the protected exchange and never cross remote ws:// or auth.connect', async (t) => {
  const fake = installFakeGateway(t);
  const { initializeDesktopConnection } = await import('./desktop-connection.js');
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const savedConnections: unknown[] = [];

  // 1) A pending desktop password over plain remote ws:// is refused before any frame is sent.
  const remoteBridge = {
    loadConnection: async () => ({
      url: 'ws://192.168.128.61:7777/ws',
      password: 'owner setup password',
      pending: true,
      rememberMe: true,
    }),
    saveConnection: async (value: unknown) => {
      savedConnections.push(value);
    },
    onResume: () => () => undefined,
  };
  Object.defineProperty(globalThis.window, 'farmslotDesktop', {
    configurable: true,
    value: remoteBridge,
  });
  t.after(() => {
    if (globalThis.window) Reflect.deleteProperty(globalThis.window, 'farmslotDesktop');
    gateway.disconnect();
  });

  await initializeDesktopConnection();
  const remoteClient = new GatewayClient();
  t.after(() => remoteClient.disconnect());
  remoteClient.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const remoteSocket = fake.sockets.at(-1)!;
  assert.deepEqual(
    remoteSocket.sent,
    [],
    'desktop password must never be sent over plain remote ws://',
  );
  assert.equal(remoteClient.connectionState, 'auth_required');
  assert.equal(remoteClient.authError?.code, 'AUTH_TRANSPORT_INSECURE');

  // 2) A pending desktop password over wss:// uses auth.session.exchange (never auth.connect with password).
  const secureBridge = {
    loadConnection: async () => ({
      url: 'wss://farm.example:7778/ws',
      password: 'owner setup password',
      pending: true,
      rememberMe: true,
    }),
    saveConnection: async (value: unknown) => {
      savedConnections.push(value);
    },
    onResume: () => () => undefined,
  };
  Object.defineProperty(globalThis.window, 'farmslotDesktop', {
    configurable: true,
    value: secureBridge,
  });
  await initializeDesktopConnection();
  const secureClient = new GatewayClient();
  t.after(() => secureClient.disconnect());
  secureClient.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const secureSocket = fake.sockets.at(-1)!;
  assert.equal(secureSocket.sent.length, 1);
  assert.equal(secureSocket.sent[0]!.method, 'auth.session.exchange');
  const exchange = fake.requests.at(-1);
  assert.equal(exchange?.method, 'auth.session.exchange');
  assert.deepEqual(exchange?.params, {
    password: 'owner setup password',
    deviceName: 'Command Center desktop',
    deviceKind: 'command-center',
  });
});

test('failed post-exchange verification clears the uncommitted session so the user can retry sign-in', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const sessionId = 'e'.repeat(32);
  const accessToken = `fsa_${sessionId}_${'a'.repeat(43)}`;
  const now = Date.now();
  const grantPayload = {
    accessToken,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${sessionId}_${'r'.repeat(43)}`,
    session: {
      id: sessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };
  let attempt = 0;
  const revokedSessionIds: string[] = [];
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange') {
      attempt += 1;
      // First attempt fails verification because auth.connect returns a mismatched principal.
      fake.authPayload =
        attempt === 1
          ? {
              ok: true,
              authMode: 'token',
              capabilities: {},
              principal: {
                id: 'wrong-principal',
                subjectKind: 'person',
                displayName: 'Wrong',
                roles: [],
              },
            }
          : {
              ok: true,
              authMode: 'token',
              capabilities: {},
              principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
            };
      return { payload: grantPayload };
    }
    if (request.method === 'auth.session.revoke') {
      const sid = (request.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) revokedSessionIds.push(sid);
      return {
        payload: { session: { ...grantPayload.session, revokedAt: new Date().toISOString() } },
      };
    }
    return undefined;
  };
  const client = new GatewayClient('ws://localhost:1234/ws');
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  await client.signIn('first attempt password');
  const refused = authRequired(client);
  client.connect();
  await refused;
  assert.equal(client.personSession ?? null, null);
  assert.deepEqual(revokedSessionIds, [sessionId]);

  // Retrying sign-in must NOT throw "Sign out this device before switching accounts."
  await client.signIn('second attempt password');
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;
  assert.equal(client.authenticatedPrincipalId, 'owner');
  assert.equal(client.personSession?.id, sessionId);
});

test('closing the socket after password exchange before auth.connect revokes the uncommitted grant over a cleanup socket', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const sessionId = 'f'.repeat(32);
  const accessToken = `fsa_${sessionId}_${'a'.repeat(43)}`;
  const now = Date.now();
  const grantPayload = {
    accessToken,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${sessionId}_${'r'.repeat(43)}`,
    session: {
      id: sessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };
  const revoked: string[] = [];
  fake.holdAuth = true;
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange') return { payload: grantPayload };
    if (request.method === 'auth.session.revoke') {
      const sid = (request.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) revoked.push(sid);
      return {
        payload: { session: { ...grantPayload.session, revokedAt: new Date().toISOString() } },
      };
    }
    return undefined;
  };
  const client = new GatewayClient('ws://localhost:1234/ws');
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  await client.signIn('dropped verification password');
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const exchangeSocket = fake.sockets.at(-1)!;
  assert.equal(
    exchangeSocket.sent.map((frame) => frame.method).includes('auth.connect'),
    true,
    'auth.connect must be in flight after exchange',
  );

  // Socket drops before auth.connect completes; allow the cleanup socket's auth.connect to succeed.
  fake.holdAuth = false;
  const refused = authRequired(client);
  fake.restart();
  await refused;
  assert.deepEqual(revoked, [sessionId]);
  assert.equal(client.personSession ?? null, null);
});

test('password-issued device sessions stay bound to their issuing URL and never refresh against unverified fallback candidates', async (t) => {
  const fake = installFakeGateway(t);
  const verifiedUrl = 'wss://gw.example/ws';
  const staleLanUrl = 'ws://192.168.1.50:7777/ws';
  fake.store.set('farmslot.gateway.url', verifiedUrl);
  fake.store.set('farmslot.gateway.candidates', JSON.stringify([verifiedUrl, staleLanUrl]));
  fake.store.set('farmslot.gateway.source', 'stored');

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const sessionId = 'e'.repeat(32);
  const accessToken = `fsa_${sessionId}_${'a'.repeat(43)}`;
  const refreshToken = `fsr_${sessionId}_${'r'.repeat(43)}`;
  const now = Date.now();
  const grantPayload = {
    accessToken,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken,
    session: {
      id: sessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
  };
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange' || request.method === 'auth.session.refresh') {
      return { payload: grantPayload };
    }
    return undefined;
  };

  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  await client.signIn('bound endpoint password');
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;

  // The saved device session must be stored ONLY under the single verified URL, never the candidate set.
  assert.ok(fake.store.get(`farmslot.gateway.person-session:${JSON.stringify([verifiedUrl])}`));
  assert.equal(
    fake.store.get(
      `farmslot.gateway.person-session:${JSON.stringify([verifiedUrl, staleLanUrl].sort())}`,
    ),
    undefined,
  );
  assert.equal(
    fake.store.get(`farmslot.gateway.person-session:${JSON.stringify([staleLanUrl])}`),
    undefined,
  );

  // Drop the verified socket and reconnect: client stays pinned to verifiedUrl and never touches staleLanUrl.
  fake.restart();
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    fake.sockets.some((socket) => socket.url === staleLanUrl),
    false,
    'reconnect after password sign-in must not rotate to an unverified LAN candidate',
  );

  // Even if another client instance starts with the stale LAN candidate first alongside verifiedUrl,
  // it must NOT send the verifiedUrl refresh token to staleLanUrl.
  fake.store.set('farmslot.gateway.url', staleLanUrl);
  fake.store.set('farmslot.gateway.candidates', JSON.stringify([staleLanUrl, verifiedUrl]));
  fake.store.set('farmslot.gateway.source', 'stored');
  const fallbackClient = new GatewayClient();
  t.after(() => fallbackClient.disconnect());
  const beforeSockets = fake.sockets.length;
  fallbackClient.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const lanSockets = fake.sockets
    .slice(beforeSockets)
    .filter((socket) => socket.url === staleLanUrl);
  assert.ok(lanSockets.length > 0);
  for (const socket of lanSockets) {
    assert.equal(
      socket.sent.some((frame) => frame.method === 'auth.session.refresh'),
      false,
      'fallback candidate must never receive a password-issued refresh token from another endpoint',
    );
  }
});

test('legacy multi-URL browser device sessions are retired cleanly with a sign-in-again prompt instead of orphaned tokens', async (t) => {
  const fake = installFakeGateway(t);
  const urlA = 'wss://gw.example/ws';
  const urlB = 'ws://192.168.1.50:7777/ws';
  const legacyKey = `farmslot.gateway.person-session:${JSON.stringify([urlA, urlB].sort())}`;
  fake.store.set('farmslot.gateway.url', urlA);
  fake.store.set('farmslot.gateway.candidates', JSON.stringify([urlA, urlB]));
  fake.store.set('farmslot.gateway.source', 'stored');
  fake.store.set(
    legacyKey,
    JSON.stringify({
      refreshToken: `fsr_${'7'.repeat(32)}_${'r'.repeat(43)}`,
      session: {
        id: '7'.repeat(32),
        principalId: 'owner',
        principalGeneration: 0,
        deviceName: 'Command Center browser',
        deviceKind: 'command-center',
        createdAt: '2026-11-16T00:00:00.000Z',
        lastRefreshedAt: '2026-11-16T00:00:00.000Z',
        refreshExpiresAt: '2027-11-16T00:00:00.000Z',
        revokedAt: null,
      },
    }),
  );

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  assert.equal(
    fake.store.get(legacyKey),
    undefined,
    'legacy multi-URL refresh token must be removed',
  );
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'AUTH_SESSION_ENDED');
  assert.match(client.authError?.message ?? '', /Sign in again/i);
});

test('desktop socket replacement after commit() succeeds preserves the committed device session without revoking it', async (t) => {
  const fake = installFakeGateway(t);
  const { initializeDesktopConnection } = await import('./desktop-connection.js');
  const { GatewayClient, gateway } = await import('./gateway-client.js');

  const sessionId = '9'.repeat(32);
  const accessToken = `fsa_${sessionId}_${'a'.repeat(43)}`;
  const refreshToken = `fsr_${sessionId}_${'r'.repeat(43)}`;
  const now = Date.now();
  const grantPayload = {
    accessToken,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken,
    session: {
      id: sessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center desktop',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };

  let clientRef: InstanceType<typeof GatewayClient> | undefined;
  let savedPersonSessionId: string | undefined;
  let storedConnection: Record<string, unknown> = {
    url: 'ws://127.0.0.1:7777/ws',
    pending: false,
  };
  const desktopBridge = {
    loadConnection: async () => storedConnection,
    saveConnection: async (next: Record<string, unknown>) => {
      storedConnection = { ...storedConnection, ...next };
      const ps = next.personSession as { session?: { id?: string } } | null | undefined;
      if (ps?.session?.id) {
        savedPersonSessionId = ps.session.id;
        // Simulate Desktop replacing the active socket right as Keychain save completes.
        clientRef?.reconnect();
      }
      return storedConnection;
    },
    openSettings: async () => {},
  };
  Object.defineProperty(globalThis.window, 'farmslotDesktop', {
    configurable: true,
    value: desktopBridge,
  });
  await initializeDesktopConnection();

  const revoked: string[] = [];
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
  };
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange' || request.method === 'auth.session.refresh') {
      return { payload: grantPayload };
    }
    if (request.method === 'auth.session.revoke') {
      const sid = (request.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) revoked.push(sid);
      return {
        payload: { session: { ...grantPayload.session, revokedAt: new Date().toISOString() } },
      };
    }
    return undefined;
  };

  const client = new GatewayClient();
  clientRef = client;
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  const reconnected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  await client.signIn('desktop committed password');
  client.connect();
  await reconnected;

  assert.equal(
    savedPersonSessionId,
    sessionId,
    'device session must be committed to desktop storage',
  );
  assert.deepEqual(
    revoked,
    [],
    'a device session that already committed to Keychain must NOT be revoked on post-commit socket replacement',
  );
  assert.equal(client.connectionState, 'connected');
  assert.equal(client.personSession?.id, sessionId);
  assert.equal(
    fake.requests.some((request) => request.method === 'auth.session.refresh'),
    true,
    'replacement socket must authenticate with the newly committed session without restarting the app',
  );
});

test('expired single-endpoint session cleanup persists immediately so subsequent password sign-in succeeds', async (t) => {
  const fake = installFakeGateway(t);
  const primaryUrl = 'ws://localhost:1234/ws';
  const secondaryUrl = 'ws://127.0.0.1:5678/ws';
  const expiredSessionId = '3'.repeat(32);
  const newSessionId = '4'.repeat(32);
  const storageKey = `farmslot.gateway.person-session:${JSON.stringify([primaryUrl])}`;
  const now = Date.now();
  fake.store.set(
    storageKey,
    JSON.stringify({
      refreshToken: `fsr_${expiredSessionId}_${'r'.repeat(43)}`,
      session: {
        id: expiredSessionId,
        principalId: 'owner',
        principalGeneration: 0,
        deviceName: 'Command Center browser',
        deviceKind: 'command-center',
        createdAt: new Date(now - 86_400_000).toISOString(),
        lastRefreshedAt: new Date(now - 86_400_000).toISOString(),
        refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
        revokedAt: null,
      },
    }),
  );
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      code: 'Ab-_'.repeat(8),
      gateways: [
        { url: primaryUrl, label: 'Primary' },
        { url: secondaryUrl, label: 'Secondary' },
      ],
    }),
    'utf8',
  ).toString('base64url');
  globalThis.location.hash = `#doctor?connect=${payload}`;

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const freshGrant = {
    accessToken: `fsa_${newSessionId}_${'a'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${newSessionId}_${'r'.repeat(43)}`,
    session: {
      id: newSessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
  };
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.refresh') {
      fake.sockets.at(-1)!.failure(request.id, {
        code: 'AUTH_SESSION_ENDED',
        message: 'Device session expired.',
      });
      return undefined;
    }
    if (request.method === 'auth.session.exchange') {
      return { payload: freshGrant };
    }
    return undefined;
  };

  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(
    fake.store.get(storageKey),
    'null',
    'confirmed expired-session cleanup must persist null to storage immediately',
  );

  // Subsequent password sign-in must NOT restore the expired session and must exchange cleanly.
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  await client.signIn('fresh recovery password');
  client.connect();
  await connected;
  assert.equal(client.personSession?.id, newSessionId);
});

test('hosted pairing link failover stages the fallback exchange so failed verification saves nothing and revokes the grant', async (t) => {
  const fake = installFakeGateway(t);
  const firstUrl = 'ws://localhost:1234/ws';
  const fallbackUrl = 'ws://127.0.0.1:5678/ws';
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      code: 'Ab-_'.repeat(8),
      gateways: [
        { url: firstUrl, label: 'Primary' },
        { url: fallbackUrl, label: 'Fallback' },
      ],
    }),
    'utf8',
  ).toString('base64url');
  globalThis.location.hash = `#doctor?connect=${payload}`;

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const sessionId = '8'.repeat(32);
  const accessToken = `fsa_${sessionId}_${'a'.repeat(43)}`;
  const now = Date.now();
  const grantPayload = {
    accessToken,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${sessionId}_${'r'.repeat(43)}`,
    session: {
      id: sessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };
  const revoked: string[] = [];
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'wrong-person', subjectKind: 'person', displayName: 'Wrong', roles: [] },
  };
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange') return { payload: grantPayload };
    if (request.method === 'auth.session.revoke') {
      const sid = (request.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) revoked.push(sid);
      return {
        payload: { session: { ...grantPayload.session, revokedAt: new Date().toISOString() } },
      };
    }
    return undefined;
  };

  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(client.gatewayUrl, firstUrl);
  client.connect();
  // Drop primary before open so candidate failover rotates to fallbackUrl before the pairing exchange.
  fake.restart();
  await flush();
  assert.equal(client.gatewayUrl, fallbackUrl);

  const refused = authRequired(client);
  t.mock.timers.tick(2000);
  await refused;

  assert.equal(
    fake.store.get(`farmslot.gateway.person-session:${JSON.stringify([fallbackUrl])}`),
    undefined,
    'failed post-exchange verification after failover must not leave a saved session on disk',
  );
  assert.deepEqual(revoked, [sessionId]);
});

test('failed connect-link pairing sets presentedSignInProof while a fresh credential-free visit stays quiet', async (t) => {
  const fake = installFakeGateway(t);
  const { visibleSignInError } = await import('./components/app-shell-sign-in.js');
  const { GatewayClient, gateway } = await import('./gateway-client.js');

  // 1) Genuine first visit with no credentials: AUTH_FAILED stays hidden.
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.connect') {
      fake.sockets.at(-1)!.failure(request.id, {
        code: 'AUTH_FAILED',
        message: 'Gateway authentication failed: token_missing.',
      });
      return undefined;
    }
    return undefined;
  };
  const freshClient = new GatewayClient('ws://localhost:1234/ws');
  t.after(() => {
    freshClient.disconnect();
    gateway.disconnect();
  });
  freshClient.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(freshClient.presentedSignInProof, false);
  assert.equal(
    visibleSignInError({
      attempted: false,
      presentedCredential: freshClient.presentedSignInProof,
      localError: '',
      gatewayError: freshClient.authError,
    }),
    '',
  );

  // 2) Connect link carrying an expired pairing code: gateway refusal IS shown even without form submit.
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      code: 'Xy-_'.repeat(8),
      gateways: [{ url: 'ws://localhost:1234/ws', label: 'Local' }],
    }),
    'utf8',
  ).toString('base64url');
  globalThis.location.hash = `#doctor?connect=${payload}`;
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange') {
      fake.sockets.at(-1)!.failure(request.id, {
        code: 'AUTH_FAILED',
        message: 'Pairing code expired.',
      });
      return undefined;
    }
    return undefined;
  };
  const linkClient = new GatewayClient();
  t.after(() => linkClient.disconnect());
  linkClient.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(linkClient.presentedSignInProof, true);
  assert.equal(
    visibleSignInError({
      attempted: false,
      presentedCredential: linkClient.presentedSignInProof,
      localError: '',
      gatewayError: linkClient.authError,
    }),
    'Pairing code expired.',
  );
});

test('delayed cleanup of a failed exchange never discards a newer sign-in attempt on replacement storage', async (t) => {
  const fake = installFakeGateway(t);
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const url = 'ws://localhost:1234/ws';
  const session1Id = '1'.repeat(32);
  const session2Id = '2'.repeat(32);
  const now = Date.now();
  const makeGrant = (id: string) => ({
    accessToken: `fsa_${id}_${'a'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${id}_${'r'.repeat(43)}`,
    session: {
      id,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  });
  let exchangeCount = 0;
  let heldRevoke: { socket: (typeof fake.sockets)[number]; id: string } | undefined;
  let heldSecondAuth: { socket: (typeof fake.sockets)[number]; id: string } | undefined;
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
  };
  fake.holdAuth = true;
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange') {
      exchangeCount += 1;
      return { payload: makeGrant(exchangeCount === 1 ? session1Id : session2Id) };
    }
    if (request.method === 'auth.session.revoke') {
      heldRevoke = { socket: fake.sockets.at(-1)!, id: request.id };
      return undefined;
    }
    return undefined;
  };

  const client = new GatewayClient(url);
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  // Sign-in #1 exchanges session1Id and pauses before auth.connect completes.
  await client.signIn('first password attempt');
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Socket drops -> revokeUncommittedBrowserGrant opens cleanup socket and waits on auth.session.revoke.
  fake.holdAuth = false;
  fake.restart();
  const deadline = Date.now() + 1_000;
  while (!heldRevoke && Date.now() < deadline)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(heldRevoke, 'sign-in #1 cleanup revoke must be in flight');

  // While sign-in #1 cleanup is still waiting, the user submits sign-in #2 (replacement storage).
  fake.holdAuth = true;
  await client.signIn('second password attempt');
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const secondSocket = fake.sockets.at(-1)!;
  const secondAuthReq = secondSocket.sent.find((frame) => frame.method === 'auth.connect');
  assert.ok(secondAuthReq, 'sign-in #2 must have staged its grant and sent auth.connect');
  heldSecondAuth = { socket: secondSocket, id: secondAuthReq.id };

  // Now fail sign-in #1's delayed cleanup socket so sign-in #1's catch handlers run while sign-in #2 is staged.
  heldRevoke.socket.failure(heldRevoke.id, {
    code: 'INTERNAL_ERROR',
    message: 'cleanup revoke failed',
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Complete sign-in #2's auth.connect: its staged grant MUST still commit and persist to localStorage.
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  heldSecondAuth.socket.response(heldSecondAuth.id, fake.authPayload);
  await connected;

  assert.equal(client.personSession?.id, session2Id);
  const storedRaw = fake.store.get(`farmslot.gateway.person-session:${JSON.stringify([url])}`);
  assert.ok(storedRaw, 'sign-in #2 committed session must be persisted in localStorage');
  assert.equal(JSON.parse(storedRaw).session.id, session2Id);
});

test('hosted connect link with an explicit token never activates a legacy stored password', async (t) => {
  const fake = installFakeGateway(t);
  const targetUrl = 'wss://hosted.example/ws';
  const hostedToken = `fs_${'b'.repeat(32)}_hostedtoken`;
  // Seed legacy browser storage with a stored password from an earlier session.
  fake.store.set(GATEWAY_PASSWORD_STORAGE_KEY, 'legacy stored password');
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      token: hostedToken,
      gateways: [{ url: targetUrl, label: 'Hosted' }],
    }),
    'utf8',
  ).toString('base64url');
  globalThis.location.hash = `#doctor?connect=${payload}`;

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;

  assert.equal(
    fake.requests.some((frame) => frame.method === 'auth.session.exchange'),
    false,
    'hosted token link must never exchange a legacy stored password',
  );
  const authConnect = fake.requests.find((frame) => frame.method === 'auth.connect');
  assert.ok(authConnect);
  assert.equal((authConnect.params as { token?: string }).token, hostedToken);
  assert.equal((authConnect.params as { password?: string }).password, undefined);
});

test('browser password sign-in refuses non-loopback http:// page origins even when gateway uses wss://', async (t) => {
  const fake = installFakeGateway(t);
  const previousLocation = globalThis.location;
  const previousSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  t.after(() => {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: previousLocation,
    });
    if (previousSecureContext) {
      Object.defineProperty(globalThis, 'isSecureContext', previousSecureContext);
    } else {
      Reflect.deleteProperty(globalThis, 'isSecureContext');
    }
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL('http://192.168.1.50:5174/#doctor'),
  });
  Object.defineProperty(globalThis, 'isSecureContext', {
    configurable: true,
    value: false,
  });

  const { GatewayClient, gateway, isPasswordProtectedBrowserOrigin } =
    await import('./gateway-client.js');
  assert.equal(isPasswordProtectedBrowserOrigin(), false);
  assert.equal(isPasswordProtectedBrowserOrigin(new URL('http://localhost:5174/'), true), true);
  assert.equal(isPasswordProtectedBrowserOrigin(new URL('https://farmslot.io/cc'), true), true);

  const client = new GatewayClient('wss://gateway.example/ws');
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const authBlocked = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'auth_required') resolve();
    }),
  );
  await client.signIn('my long password');
  client.connect();
  await authBlocked;

  assert.equal(client.authError?.code, 'AUTH_TRANSPORT_INSECURE');
  assert.equal(
    fake.requests.some((frame) => frame.method === 'auth.session.exchange'),
    false,
    'password must never be exchanged from an insecure non-loopback http:// page',
  );
});

test('explicit password sign-in does not silently restore a fallback candidate saved session after failover', async (t) => {
  const fake = installFakeGateway(t);
  const primaryUrl = 'wss://primary.example/ws';
  const fallbackUrl = 'wss://fallback.example/ws';
  const fallbackSessionId = '7'.repeat(32);
  const now = Date.now();
  // Seed a valid saved person device session on the fallback candidate URL.
  fake.store.set(
    `farmslot.gateway.person-session:${JSON.stringify([fallbackUrl])}`,
    JSON.stringify({
      refreshToken: `fsr_${fallbackSessionId}_${'r'.repeat(43)}`,
      session: {
        id: fallbackSessionId,
        principalId: 'fallback-user',
        principalGeneration: 0,
        deviceName: 'Command Center browser',
        deviceKind: 'command-center',
        createdAt: new Date(now).toISOString(),
        lastRefreshedAt: new Date(now).toISOString(),
        refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
        revokedAt: null,
      },
    }),
  );
  fake.store.set('farmslot.gateway.candidates', JSON.stringify([primaryUrl, fallbackUrl]));
  fake.store.set('farmslot.gateway.url', primaryUrl);

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(client.gatewayUrl, primaryUrl);
  await client.signIn('my primary password');
  client.connect();
  // Primary drops before opening; failover advances to fallbackUrl which has a saved session.
  fake.restart();
  await flush();
  assert.equal(client.gatewayUrl, fallbackUrl);

  t.mock.timers.tick(2000);
  await flush();
  await flush();
  await flush();

  assert.equal(client.connectionState, 'auth_required');
  assert.equal(client.authError?.code, 'AUTH_REQUIRED');
  assert.equal(
    fake.requests.some((frame) => frame.method === 'auth.session.refresh'),
    false,
    'explicit sign-in failover must not silently restore the fallback account session',
  );
  assert.equal(
    fake.requests.some((frame) => frame.method === 'auth.session.exchange'),
    false,
    'explicit password bound to primaryUrl must never be sent to fallbackUrl',
  );
});

test('hosted connect links ignore password fields and never send link passwords to any gateway', async (t) => {
  const fake = installFakeGateway(t);
  const { parseHostedGatewayConnection } = await import('./gateway-url.js');
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      password: 'leaked-link-password',
      gateways: [{ url: 'wss://hosted.example/ws', label: 'Hosted' }],
    }),
    'utf8',
  ).toString('base64url');
  const hash = `#doctor?connect=${payload}`;

  assert.equal(parseHostedGatewayConnection(hash).password, undefined);
  globalThis.location.hash = hash;
  fake.holdAuth = true;

  const replacedUrls: string[] = [];
  globalThis.history.replaceState = (
    _state: unknown,
    _title: string,
    url?: string | URL | null,
  ) => {
    if (url !== undefined && url !== null) replacedUrls.push(String(url));
  };
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  assert.ok(
    replacedUrls.includes('#doctor'),
    `legacy connect link containing an ignored password must still be stripped from location.hash (got ${JSON.stringify(replacedUrls)})`,
  );
  assert.equal(
    replacedUrls.some((entry) => entry.includes('connect=')),
    false,
  );
  const authRequired = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'auth_required') resolve();
    }),
  );
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const authReq = fake.requests.find((frame) => frame.method === 'auth.connect');
  assert.ok(authReq, 'should attempt unauthenticated auth.connect rather than password exchange');
  fake.sockets.at(-1)!.failure(authReq.id, {
    code: 'AUTH_FAILED',
    message: 'Gateway authentication failed: token_missing.',
  });
  await authRequired;

  assert.equal(
    fake.requests.some((frame) => frame.method === 'auth.session.exchange'),
    false,
    'hosted link password must never trigger auth.session.exchange',
  );
  for (const req of fake.requests) {
    assert.equal((req.params as { password?: string } | undefined)?.password, undefined);
  }
});

test('explicit password sign-in keeps failover blocked across mid-exchange drop and slow grant cleanup', async (t) => {
  const primaryUrl = 'wss://primary.example/ws';
  const fallbackUrl = 'wss://fallback.example/ws';
  const fallbackSessionId = '8'.repeat(32);
  const issuedSessionId = '9'.repeat(32);
  const fake = installFakeGateway(t, 'owner');
  const now = Date.now();
  const grantPayload = {
    accessToken: `fsa_${issuedSessionId}_${'a'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${issuedSessionId}_${'r'.repeat(43)}`,
    session: {
      id: issuedSessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center browser',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };

  // Seed a saved person device session on the fallback gateway.
  fake.store.set(
    `farmslot.gateway.person-session:${JSON.stringify([fallbackUrl])}`,
    JSON.stringify({
      refreshToken: `fsr_${fallbackSessionId}_${'r'.repeat(43)}`,
      session: {
        id: fallbackSessionId,
        principalId: 'fallback-user',
        principalGeneration: 0,
        deviceName: 'Fallback Browser',
        deviceKind: 'command-center',
        createdAt: new Date(now).toISOString(),
        lastRefreshedAt: new Date(now).toISOString(),
        refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
        revokedAt: null,
      },
    }),
  );
  fake.store.set('farmslot.gateway.url', primaryUrl);
  fake.store.set('farmslot.gateway.candidates', JSON.stringify([primaryUrl, fallbackUrl]));
  fake.store.set('farmslot.gateway.source', 'stored');

  // Hold auth.connect on primary so we can drop the socket after exchange issues a grant,
  // and hold cleanup auth.connect long enough to verify failover stays blocked during slow cleanup.
  const revoked: string[] = [];
  fake.holdAuth = true;
  fake.responseForRequest = (frame) => {
    if (frame.method === 'auth.session.exchange') return { payload: grantPayload };
    if (frame.method === 'auth.session.revoke') {
      const sid = (frame.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) revoked.push(sid);
      return {
        payload: { session: { ...grantPayload.session, revokedAt: new Date().toISOString() } },
      };
    }
    return undefined;
  };

  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  const authRequired = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'auth_required') resolve();
    }),
  );

  await client.signIn('primary owner secret password');
  client.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));

  const primarySocket = fake.sockets.find((socket) => socket.url === primaryUrl);
  assert.ok(primarySocket, 'primary socket should be open');
  assert.equal(
    primarySocket.sent.some((frame) => frame.method === 'auth.connect'),
    true,
    'auth.connect must be in flight after exchange',
  );

  // Drop primary mid-verification: revokeUncommittedBrowserGrant opens a cleanup socket to
  // primaryUrl. Even while cleanup waits, failover must NOT advance to fallbackUrl.
  fake.restart();
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(client.gatewayUrl, primaryUrl);
  assert.equal(client.recoveryEnabled, false);
  assert.equal(
    fake.sockets.some((socket) => socket.url === fallbackUrl),
    false,
    'failover must stay blocked while explicit sign-in grant cleanup is settling',
  );

  // Complete auth.connect on the revocation cleanup socket so cleanup finishes cleanly.
  const cleanupSocket = fake.sockets.find(
    (socket) => socket !== primarySocket && socket.url === primaryUrl,
  );
  assert.ok(cleanupSocket, 'uncommitted grant cleanup should connect back to primaryUrl');
  const cleanupAuth = [...fake.requests].reverse().find((frame) => frame.method === 'auth.connect');
  assert.ok(cleanupAuth, 'cleanup socket should send auth.connect before revoking');
  cleanupSocket.response(cleanupAuth.id, {
    ok: true,
    authMode: 'token',
    principal: { id: 'owner', displayName: 'owner', subjectKind: 'person', roles: [] },
    capabilities: {
      gatewayPing: true,
      resourceChanges: true,
      conditionalFileWrites: false,
    },
  });

  await authRequired;
  assert.deepEqual(revoked, [issuedSessionId]);
  assert.equal(client.gatewayUrl, primaryUrl);
  assert.equal(client.connectionState, 'auth_required');
  assert.equal(
    fake.sockets.some((socket) => socket.url === fallbackUrl),
    false,
    'fallback candidate must never open or restore its saved session after mid-exchange drop',
  );
});

test('socket closing during desktop storage.commit reconnects with the committed session instead of marking a closed socket connected', async (t) => {
  const fake = installFakeGateway(t, 'owner');
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  const sessionId = 'c'.repeat(32);
  const now = Date.now();
  const grantPayload = {
    accessToken: `fsa_${sessionId}_${'a'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${sessionId}_${'r'.repeat(43)}`,
    session: {
      id: sessionId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Command Center desktop',
      deviceKind: 'command-center',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };

  let storedConnection: Record<string, unknown> = {
    url: 'wss://desktop-close.example/ws',
    rememberMe: true,
    pending: false,
  };
  let closedDuringCommit = false;
  const desktopBridge = {
    loadConnection: async () => storedConnection,
    saveConnection: async (next: Record<string, unknown>) => {
      storedConnection = { ...storedConnection, ...next };
      const ps = next.personSession as { session?: { id?: string } } | null | undefined;
      if (ps?.session?.id && !closedDuringCommit) {
        closedDuringCommit = true;
        // Close the active socket while Keychain commit awaits (without replacing it yet).
        fake.restart();
      }
      return storedConnection;
    },
    openSettings: async () => {},
  };
  Object.defineProperty(globalThis.window, 'farmslotDesktop', {
    configurable: true,
    value: desktopBridge,
  });
  await initializeDesktopConnection();

  const revoked: string[] = [];
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
  };
  fake.responseForRequest = (request) => {
    if (request.method === 'auth.session.exchange' || request.method === 'auth.session.refresh') {
      return { payload: grantPayload };
    }
    if (request.method === 'auth.session.revoke') {
      const sid = (request.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) revoked.push(sid);
      return {
        payload: { session: { ...grantPayload.session, revokedAt: new Date().toISOString() } },
      };
    }
    return undefined;
  };

  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  const states: string[] = [];
  const connectedOnLiveSocket = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      states.push(state);
      if (state === 'connected') resolve();
    }),
  );

  await client.signIn('desktop close-during-commit password');
  client.connect();
  await connectedOnLiveSocket;

  assert.equal(closedDuringCommit, true);
  assert.equal(
    fake.sockets.length,
    2,
    'client must open a replacement socket when the first socket closed during commit()',
  );
  assert.equal(fake.sockets[0].readyState, 3, 'first socket closed during commit');
  assert.equal(
    fake.sockets[1].readyState,
    1,
    'connected state must reflect the live second socket',
  );
  assert.equal(
    states.includes('auth_required'),
    false,
    'must not prompt for the password again after commit succeeded',
  );
  assert.equal(
    fake.requests.filter((request) => request.method === 'auth.session.exchange').length,
    1,
    'password must only be exchanged once',
  );
  assert.deepEqual(revoked, [], 'committed session must not be revoked');
  assert.equal(client.connectionState, 'connected');
  assert.equal(client.personSession?.id, sessionId);
});

test('desktop pending no-credential handoff completes cleanly against a solo gateway (authMode: none)', async (t) => {
  const fake = installFakeGateway(t, 'local-admin');
  const { GatewayClient, gateway } = await import('./gateway-client.js');

  let storedConnection: Record<string, unknown> = {
    url: 'ws://127.0.0.1:7777/ws',
    rememberMe: true,
    pending: true,
  };
  const savedPayloads: Array<Record<string, unknown>> = [];
  const desktopBridge = {
    loadConnection: async () => storedConnection,
    saveConnection: async (next: Record<string, unknown>) => {
      savedPayloads.push(next);
      storedConnection = { ...storedConnection, ...next, pending: false };
      return storedConnection;
    },
    openSettings: async () => {},
  };
  Object.defineProperty(globalThis.window, 'farmslotDesktop', {
    configurable: true,
    value: desktopBridge,
  });
  await initializeDesktopConnection();

  fake.authPayload = {
    ok: true,
    authMode: 'none',
    capabilities: {},
    principal: {
      id: 'local-admin',
      subjectKind: 'person',
      displayName: 'Local Admin',
      roles: [{ role: 'admin', scope: { kind: 'global' } }],
    },
  };

  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });

  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;

  assert.equal(client.connectionState, 'connected');
  assert.equal(client.authenticatedPrincipalId, 'local-admin');
  assert.equal(
    savedPayloads.length,
    1,
    'Desktop must persist the no-credential connection to clear pending handoff on a solo gateway',
  );
  assert.equal(savedPayloads[0].token, undefined);
});

test('syncBrowserHttpAuthCookie never writes plaintext passwords or person session tokens to document.cookie', async (t) => {
  // installFakeGateway(t) captures and restores globalThis.location and globalThis.document in t.after.
  installFakeGateway(t);
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: {
      protocol: 'http:',
      host: 'localhost:7777',
      hostname: 'localhost',
      origin: 'http://localhost:7777',
      hash: '',
    },
  });
  const { syncBrowserHttpAuthCookie } = await import('./gateway-client.js');

  const writes: string[] = [];
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => writes.join('; '),
    set: (value: string) => {
      writes.push(value);
    },
  });

  // Plaintext password must never be written; legacy password and auth cookies are actively cleared.
  syncBrowserHttpAuthCookie({ password: 'my-secret-password' }, 'ws://localhost:7777/ws');
  assert.equal(
    writes.some((entry) => entry.includes('my-secret-password')),
    false,
    'plaintext password must never be written to document.cookie',
  );
  assert.ok(
    writes.some((entry) =>
      entry.startsWith('farmslot_gateway_password=; Path=/; SameSite=Strict; Max-Age=0'),
    ),
  );
  assert.ok(
    writes.some((entry) =>
      entry.startsWith('farmslot_gateway_credential=; Path=/; SameSite=Strict; Max-Age=0'),
    ),
  );

  // Person session access tokens (`fsa_*`) must never be written to cookies.
  writes.length = 0;
  const fsaToken = `fsa_${'a'.repeat(32)}_${'b'.repeat(43)}`;
  syncBrowserHttpAuthCookie({ token: fsaToken }, 'ws://localhost:7777/ws');
  assert.equal(
    writes.some((entry) => entry.includes(fsaToken)),
    false,
    'person session access token must never be written to document.cookie',
  );

  // Cross-origin gateway URL must not write cookies.
  writes.length = 0;
  syncBrowserHttpAuthCookie({ token: 'service-token-123' }, 'ws://other-host.local:7777/ws');
  assert.equal(
    writes.some((entry) => entry.includes('service-token-123')),
    false,
    'cross-origin gateway must not write credential cookie',
  );

  // Non-person service token on same origin writes a session-scoped SameSite=Strict cookie (no 30-day Max-Age).
  writes.length = 0;
  syncBrowserHttpAuthCookie({ token: 'service-token-123' }, 'ws://localhost:7777/ws');
  const setCookie = writes.find((entry) =>
    entry.startsWith('farmslot_gateway_credential=service-token-123'),
  );
  assert.ok(setCookie, 'expected session-scoped cookie for same-origin service token');
  assert.match(setCookie, /SameSite=Strict/);
  assert.doesNotMatch(
    setCookie,
    /Max-Age=/i,
    'credential cookie must be session-scoped without Max-Age',
  );

  // Over HTTPS, same-origin service token cookie includes the Secure flag.
  writes.length = 0;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: {
      protocol: 'https:',
      host: 'gateway.example',
      hostname: 'gateway.example',
      origin: 'https://gateway.example',
      hash: '',
    },
  });
  syncBrowserHttpAuthCookie({ token: 'service-token-tls' }, 'wss://gateway.example/ws');
  const secureCookie = writes.find((entry) =>
    entry.startsWith('farmslot_gateway_credential=service-token-tls'),
  );
  assert.ok(secureCookie, 'expected session-scoped cookie for same-origin HTTPS service token');
  assert.match(secureCookie, /SameSite=Strict; Secure$/);
  assert.doesNotMatch(secureCookie, /Max-Age=/i);
});
