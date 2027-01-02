import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';

import type { AppStateStatus } from 'react-native';

import {
  createSourceCommandClient,
  Events,
  type GatewayAuthConnectResult,
  Methods,
  type ResponseFrame,
  SourceStatusController,
} from '@farmslot/protocol';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  createResourceCacheTransport,
  type GatewayResourceCache,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { sourceStatusFixture } from '../../../../packages/protocol/test/fixtures/source-status';
import { mountHook } from '../hooks/hook-harness.fixtures';

import * as inputQueue from './terminal-input-queue';

const appStateListeners = new Set<(state: AppStateStatus) => void>();
mock.module('react-native', {
  namedExports: {
    AppState: {
      addEventListener: (_event: string, listener: (state: AppStateStatus) => void) => {
        appStateListeners.add(listener);
        return { remove: () => appStateListeners.delete(listener) };
      },
    },
  },
});

class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static sockets: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<{ id: string; method: string; params: unknown }> = [];
  constructor(readonly url: string) {
    Socket.sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  response(id: string, payload: unknown, resourceState?: ResponseFrame['resourceState']) {
    this.onmessage?.({
      data: JSON.stringify({ type: 'res', id, ok: true, payload, resourceState }),
    });
  }
  failure(id: string, error: NonNullable<ResponseFrame['error']>) {
    this.onmessage?.({ data: JSON.stringify({ type: 'res', id, ok: false, error }) });
  }
  event(event: string, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type: 'event', event, payload }) });
  }
}

function auth(
  id: string,
  access: 'farm' | 'native' | 'none',
  subjectKind: 'person' | 'service' = 'service',
): GatewayAuthConnectResult {
  return {
    ok: true,
    clientKind: 'companion',
    authMode: 'token',
    authenticatedAt: Date.now(),
    principal: { id, displayName: id, subjectKind, roles: [] },
    capabilities: {
      httpBearerAuth: true,
      voiceInstructionFormatting: false,
      gatewayPing: true,
      workspaceAccess: access,
    },
  };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test(
  'native shared collection transport preserves active, history and decision deadlines',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const outcomes: string[] = [];
      const reads = [
        client.requestResource('run.list', { active: true }).catch((error: Error) => {
          outcomes.push(error.message);
        }),
        client.requestResource('run.list', { limit: 80, sort: 'newest' }).catch((error: Error) => {
          outcomes.push(error.message);
        }),
        client.requestResource('decision.list', {}).catch((error: Error) => {
          outcomes.push(error.message);
        }),
      ];
      await settle();
      t.mock.timers.tick(20_000);
      await settle();
      assert.equal(outcomes.length, 1);
      assert.match(outcomes[0], /20000/);
      t.mock.timers.tick(10_000);
      await settle();
      assert.equal(outcomes.length, 2);
      assert.match(outcomes[1], /30000/);
      t.mock.timers.tick(30_000);
      await Promise.all(reads);
      assert.equal(outcomes.length, 3);
      assert.match(outcomes[2], /60000/);
    } finally {
      client.disconnect();
      globalThis.WebSocket = original;
    }
  },
);

test(
  'shared Sources reads survive slow receipt verification while ordinary reads still time out',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      writable: true,
      value: Socket,
    });
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const sources = client.requestResource('sources.status', {}).then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      const sourcesId = socket.sent.at(-1)!.id;
      const runs = assert.rejects(
        client.requestResource('task.progress', { slotId: 'ordinary' }),
        /timed out/,
      );
      t.mock.timers.tick(31_000);
      const resourceState = { epoch: 'test', dependencies: [] };
      socket.response(sourcesId, { configured: true }, resourceState);
      await runs;
      assert.deepEqual(await sources, { value: { data: { configured: true }, resourceState } });
    } finally {
      client.disconnect();
      globalThis.WebSocket = original;
    }
  },
);

test('opening and reading a slow conversation outlasts the ordinary deadline and stays bounded', async (t) => {
  const original = globalThis.WebSocket;
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: Socket,
  });
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
  try {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    socket.response(socket.sent[0].id, auth('admin', 'farm'));
    await settle();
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
  } finally {
    client.disconnect();
    globalThis.WebSocket = original;
  }
});

test(
  'native current-run reads use the shared bounded gate-inspection budget',
  { timeout: 4000 },
  async (t) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      writable: true,
      value: Socket,
    });
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19777', { token: 'fixture' });
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('fixture', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      let settled = false;
      const reading = client.requestResource('run.get', { runId: 'slow-gate' }).then(
        (value) => {
          settled = true;
          return { value };
        },
        (error: Error) => {
          settled = true;
          return { error };
        },
      );
      t.mock.timers.tick(81_332);
      await settle();
      assert.equal(
        settled,
        false,
        'the native client must not reject the measured slow inspection',
      );
      t.mock.timers.tick(38_669);
      const outcome = await reading;
      assert.ok('error' in outcome);
      assert.match(outcome.error.message, /Request run.get timed out after 120000ms/);
    } finally {
      client.disconnect();
      if (original) Object.defineProperty(globalThis, 'WebSocket', original);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    }
  },
);

for (const code of ['TIMEOUT', 'AUTH_FAILED']) {
  test(`native reconnect ${code} ${code === 'TIMEOUT' ? 'preserves' : 'deletes'} cached observations`, async () => {
    const original = globalThis.WebSocket;
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
    const store = createMemoryResourceStore();
    const cache = createGatewayResourceCache({
      store,
      transport: createResourceCacheTransport(client, () => ({
        id: client.connectionGeneration,
        connected: client.connectionState === 'connected',
        gatewayUrl: 'ws://localhost:19777',
        authentication: client.authenticatedConnection,
      })),
    });
    try {
      client.connect();
      let socket = Socket.sockets.at(-1)!;
      socket.open();
      const result = auth('operator', 'farm');
      result.principal!.generation = 0;
      result.capabilities.resourceChanges = { version: 1, epoch: 'test', versionLists: false };
      socket.response(socket.sent[0].id, result);
      await settle();
      const query = { ...resourceQuery<{ value: string }>('sources.status'), persisted: true };
      const done = cache.retry(query);
      await settle();
      socket.response(
        socket.sent.at(-1)!.id,
        { value: 'cached' },
        {
          epoch: 'test',
          dependencies: [{ key: { family: 'sources', scope: 'farm' }, revision: 0 }],
        },
      );
      assert.equal((await done).status, 'ready');
      client.reconnect();
      socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.failure(socket.sent.at(-1)!.id, { code, message: code });
      await settle();
      const state = await cache.retry(query);
      assert.equal(store.deleted, code === 'AUTH_FAILED');
      assert.equal(state.data?.value, code === 'TIMEOUT' ? 'cached' : undefined);
      if (code === 'TIMEOUT') assert.equal(state.status, 'stale');
      if (code === 'TIMEOUT') {
        await client.clearAccountSession();
        client.disconnect();
        await cache.retry(query);
        assert.equal(
          store.deleted,
          true,
          'sign-out while disconnected must delete the retained store',
        );
        assert.equal(cache.read(query).data, undefined);
      }
    } finally {
      await cache.dispose();
      client.disconnect();
      globalThis.WebSocket = original;
    }
  });
}

test('resource frames preserve stamps and cancellation covers connection waits and pending reads', async () => {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
  try {
    const preAborted = new AbortController();
    preAborted.abort();
    const before = Socket.sockets.length;
    await assert.rejects(
      client.requestResource('sources.status', {}, preAborted.signal),
      /aborted/,
    );
    assert.equal(Socket.sockets.length, before);
    const waiting = new AbortController();
    const cancelledWait = assert.rejects(
      client.requestResource('sources.status', {}, waiting.signal),
      /aborted/,
    );
    waiting.abort();
    await cancelledWait;
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    socket.response(socket.sent[0].id, auth('admin', 'farm'));
    await settle();
    const stamp = {
      epoch: 'test',
      dependencies: [{ key: { family: 'sources' as const, scope: 'farm' as const }, revision: 2 }],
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
  } finally {
    client.disconnect();
    globalThis.WebSocket = originalSocket;
  }
});

test('native authentication is published before listeners and never sends a farm bootstrap request', async () => {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777', { token: 'owner' });
  const observed: string[] = [];
  client.onConnectionChange((state) => {
    if (state === 'connected')
      observed.push(`${client.authenticatedPrincipal?.id}:${client.workspaceAccess}`);
  });
  try {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    socket.response(socket.sent[0].id, auth('owner-a', 'native'));
    await settle();
    assert.deepEqual(observed, ['owner-a:native']);
    await assert.rejects(client.request(Methods.FLEET_STATUS), /cannot access farm/);
    await assert.rejects(
      client.request(Methods.NATIVE_SESSION_READ, { worker: { runId: 'run' } }),
      /cannot access farm/,
    );
    const request = client.request(Methods.NATIVE_SESSION_LIST);
    socket.response(socket.sent.at(-1)!.id, { sessions: [] });
    assert.deepEqual(await request, { sessions: [] });
    assert.deepEqual(
      socket.sent.map((frame) => frame.method),
      [Methods.AUTH_CONNECT, Methods.NATIVE_SESSION_LIST],
    );
    let leaked = false;
    client.subscribe('fleet.updated', () => {
      leaked = true;
    });
    socket.event('fleet.updated', { marker: 'protected' });
    assert.equal(leaked, false);
  } finally {
    client.disconnect();
    globalThis.WebSocket = originalSocket;
  }
});

test('settled old account responses and queued requests cannot cross a credential replacement', async () => {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
  try {
    client.connect();
    const old = Socket.sockets.at(-1)!;
    old.open();
    old.response(old.sent[0].id, auth('admin', 'farm'));
    await settle();
    const request = assert.rejects(client.request(Methods.FLEET_STATUS), /identity changed/);
    old.response(old.sent.at(-1)!.id, { marker: 'old-admin' });
    client.setConnection('ws://localhost:19777', { token: 'owner' });
    assert.equal(client.authenticatedPrincipal, null);
    assert.equal(client.workspaceAccess, 'none');
    await request;
    const current = Socket.sockets.at(-1)!;
    current.open();
    current.response(current.sent[0].id, auth('owner-a', 'native'));
    await settle();
    const authenticatedId = () => client.authenticatedPrincipal?.id;
    assert.equal(authenticatedId(), 'owner-a');
    assert.deepEqual(
      current.sent.map((frame) => frame.method),
      [Methods.AUTH_CONNECT],
    );
  } finally {
    client.disconnect();
    globalThis.WebSocket = originalSocket;
  }
});

test('policy revocation clears authority before disconnect listeners and farm compatibility remains', async () => {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777', { token: 'admin' });
  try {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    socket.response(socket.sent[0].id, auth('admin', 'farm'));
    await settle();
    const request = client.request(Methods.FLEET_STATUS);
    socket.response(socket.sent.at(-1)!.id, { fleet: 'allowed' });
    assert.deepEqual(await request, { fleet: 'allowed' });
    let disconnectedAccess: string | undefined;
    client.onConnectionChange((state) => {
      if (state === 'disconnected') disconnectedAccess = client.workspaceAccess;
    });
    socket.close(1008);
    assert.equal(disconnectedAccess, 'none');
    assert.equal(client.authenticatedPrincipal, null);
  } finally {
    client.disconnect();
    globalThis.WebSocket = originalSocket;
  }
});

test('native RPC rejection preserves its code, details and next action', async () => {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777');
  try {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    socket.response(socket.sent[0].id, auth('admin', 'farm'));
    await settle();
    const rejection = {
      code: 'SOURCE_STATE_STALE',
      message: 'Source pins changed before applying this request.',
      details: { expectedPinRevision: 2, pinRevision: 3 },
      userAction: 'Review current source pins and try again.',
    };
    const request = assert.rejects(client.request(Methods.SOURCES_PIN), (error: Error) => {
      assert(error instanceof Error);
      for (const [key, value] of Object.entries(rejection))
        assert.deepEqual(Reflect.get(error, key), value);
      return true;
    });
    socket.failure(socket.sent.at(-1)!.id, rejection);
    await request;
  } finally {
    client.disconnect();
    globalThis.WebSocket = originalSocket;
  }
});

test('native stale source rejection releases editing and prepares a fresh command', async () => {
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777');
  let cache: GatewayResourceCache | undefined;
  const stamp = (revision = 0) => ({
    epoch: 'native-source-test',
    dependencies: [{ key: { family: 'sources' as const, scope: 'farm' as const }, revision }],
  });
  try {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    const authenticated = auth('admin', 'farm');
    authenticated.principal!.generation = 0;
    authenticated.capabilities.resourceChanges = {
      version: 1,
      epoch: 'native-source-test',
      versionLists: false,
    };
    socket.response(socket.sent[0].id, authenticated);
    await settle();
    cache = createGatewayResourceCache({
      transport: createResourceCacheTransport(client, () => ({
        id: client.connectionGeneration,
        connected: client.connectionState === 'connected',
        gatewayUrl: client.gatewayUrl,
        authentication: client.authenticatedConnection,
      })),
    });
    const controller = new SourceStatusController(
      createSourceCommandClient(
        (method, params) => client.request(method, params),
        () => cache,
      ),
      {
        connectionKey: 'farm',
        target: { scope: 'farm', targetId: 'farm' },
        actions: ['pin'],
      },
      cache,
    );
    const refresh = controller.refresh();
    await settle();
    socket.response(socket.sent.at(-1)!.id, sourceStatusFixture(), stamp());
    await refresh;
    controller.select({ sourceId: 'pack', selection: 'branch', ref: 'experiment' });
    const stale = controller.apply('pin', 'pack');
    await settle();
    socket.response(socket.sent.at(-1)!.id, sourceStatusFixture(), stamp());
    await settle();
    const oldCommand = socket.sent.at(-1)!;
    assert.equal(oldCommand.method, Methods.SOURCES_PIN);
    socket.failure(oldCommand.id, {
      code: 'SOURCE_STATE_STALE',
      message: 'Source pins changed before applying this request.',
      details: { pinRevision: 3 },
    });
    await stale;
    assert.equal(controller.getSnapshot().pending, undefined);
    assert.equal(controller.getSnapshot().canRetry, false);
    assert.equal(controller.getSnapshot().canEdit, true);
    assert(controller.getSnapshot().operationError?.includes('Source pins changed'));

    const freshStatus = { ...sourceStatusFixture(), pinRevision: 3 };
    const refreshed = controller.refresh();
    await settle();
    socket.response(socket.sent.at(-1)!.id, freshStatus, stamp());
    await refreshed;
    assert(controller.getSnapshot().operationError?.includes('Source pins changed'));
    controller.select({ sourceId: 'pack', selection: 'branch', ref: 'experiment/fresh' });
    const fresh = controller.apply('pin', 'pack');
    await settle();
    socket.response(socket.sent.at(-1)!.id, freshStatus, stamp());
    await settle();
    const freshCommand = socket.sent.at(-1)!;
    assert.equal(freshCommand.method, Methods.SOURCES_PIN);
    const oldParams = oldCommand.params as Record<string, unknown>;
    const freshParams = freshCommand.params as Record<string, unknown>;
    assert.notEqual(freshParams.operationId, oldParams.operationId);
    assert.equal(freshParams.expectedPinRevision, 3);
    assert.equal(freshParams.ref, 'experiment/fresh');
    socket.response(freshCommand.id, { operationId: freshParams.operationId });
    await fresh;
    assert.equal(
      socket.sent.at(-1)!.method,
      Methods.SOURCES_PIN,
      'A command acknowledgement does not start a settle read',
    );
    socket.event(Events.RESOURCE_CHANGED, {
      version: 1,
      epoch: 'native-source-test',
      changes: [{ key: { family: 'sources', scope: 'farm' }, revision: 1, kind: 'updated' }],
    });
    await settle();
    assert.equal(socket.sent.at(-1)!.method, Methods.SOURCES_STATUS);
    socket.response(socket.sent.at(-1)!.id, freshStatus, stamp(1));
    await settle();
    assert.equal(controller.getSnapshot().operationError, undefined);
    assert.equal(controller.getSnapshot().pending, undefined);
    assert.equal(controller.getSnapshot().canEdit, true);
    controller.dispose();
  } finally {
    await cache?.dispose();
    client.disconnect();
    globalThis.WebSocket = originalSocket;
  }
});

function personGrant() {
  const now = Date.now();
  return {
    session: {
      id: 'a'.repeat(32),
      principalId: 'person-owner',
      principalGeneration: 0,
      deviceName: 'Companion',
      deviceKind: 'companion' as const,
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 30 * 86400_000).toISOString(),
      revokedAt: null,
    },
    refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
    accessToken: `fsa_${'a'.repeat(32)}_${'s'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
  };
}

test('a native foreground read deletes cached data after its attempted refresh confirms session end', async () => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { GatewayClient } = await import('./gateway-client');
  const grant = personGrant();
  const client = new GatewayClient('ws://localhost:19777', {
    sessionStorage: {
      load: async () => ({ session: grant.session, refreshToken: grant.refreshToken }),
      save: async () => {},
    },
    personSessionRequired: true,
  });
  const store = createMemoryResourceStore();
  const cache = createGatewayResourceCache({
    store,
    transport: createResourceCacheTransport(client, () => ({
      id: client.connectionGeneration,
      connected: client.connectionState === 'connected',
      gatewayUrl: 'ws://localhost:19777',
      authentication: client.authenticatedConnection,
    })),
  });
  try {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    await settle();
    socket.response(socket.sent.at(-1)!.id, grant);
    await settle();
    const result = auth('person-owner', 'farm', 'person');
    result.principal!.generation = 0;
    result.capabilities.resourceChanges = { version: 1, epoch: 'test', versionLists: false };
    socket.response(socket.sent.at(-1)!.id, result);
    await settle();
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
    await settle();
    socket.failure(socket.sent.at(-1)!.id, {
      code: 'AUTH_SESSION_ENDED',
      message: 'Refresh required',
    });
    await settle();
    assert.equal(socket.sent.at(-1)!.method, Methods.AUTH_SESSION_REFRESH);
    socket.failure(socket.sent.at(-1)!.id, {
      code: 'AUTH_SESSION_ENDED',
      message: 'Session revoked',
    });
    await refused;
    await cache.retry(query);
    assert.equal(client.resourceConnectionReason, 'session-ended');
    assert.equal(client.authenticatedConnection, undefined);
    assert.equal(cache.read(query).data, undefined);
    assert(store.deleted);
  } finally {
    await cache.dispose();
    client.disconnect();
    globalThis.WebSocket = original;
  }
});

test('a saved person login renews through the gateway after app reload and reconnect', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const grant = personGrant();
  let saved = { session: grant.session, refreshToken: grant.refreshToken };
  const storage = {
    load: async () => saved,
    save: async (value: typeof saved | null) => {
      if (value) saved = value;
    },
  };
  let client = new GatewayClient('ws://localhost:19777', {
    sessionStorage: storage,
    personSessionRequired: true,
  });
  const authenticate = async () => {
    client.connect();
    const socket = Socket.sockets.at(-1)!;
    socket.open();
    await settle();
    assert.equal(socket.sent[0].method, Methods.AUTH_SESSION_REFRESH);
    socket.response(socket.sent[0].id, personGrant());
    await settle();
    assert.equal(socket.sent.at(-1)!.method, Methods.AUTH_CONNECT);
    socket.response(socket.sent.at(-1)!.id, auth('person-owner', 'native', 'person'));
    await settle();
    assert.equal(client.workspaceAccess, 'native');
    return socket;
  };
  try {
    await authenticate();
    assert.ok(client.httpAuthHeaders.Authorization?.startsWith('Bearer fsa_'));
    client.disconnect();
    client = new GatewayClient('ws://localhost:19777', {
      sessionStorage: storage,
      personSessionRequired: true,
    });
    const socket = await authenticate();
    socket.close(1012);
    client.reconnect();
    await authenticate();
  } finally {
    client.disconnect();
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  }
});

test('a superseded person refresh cannot cross a selected service profile', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const grant = personGrant();
  let writes = 0;
  const client = new GatewayClient('ws://localhost:19777', {
    sessionStorage: {
      load: async () => ({ session: grant.session, refreshToken: grant.refreshToken }),
      save: async () => {
        writes += 1;
      },
    },
    personSessionRequired: true,
  });
  try {
    client.connect();
    const old = Socket.sockets.at(-1)!;
    old.open();
    await settle();
    await client.setConnection('ws://localhost:19778', { token: 'selected-service' }, true);
    const selected = Socket.sockets.at(-1)!;
    selected.open();
    selected.response(selected.sent[0].id, auth('service-owner', 'farm'));
    await settle();
    old.response(old.sent[0].id, grant);
    await settle();
    assert.equal(client.authenticatedPrincipal?.id, 'service-owner');
    assert.equal(writes, 0);
  } finally {
    client.disconnect();
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  }
});

test('a slow visual judgment remains pending until its response or disconnection', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19777', { token: 'fixture-person' });
  t.after(() => {
    client.disconnect();
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
  });
  client.connect();
  const socket = Socket.sockets.at(-1)!;
  socket.open();
  socket.response(socket.sent[0].id, auth('fixture-person', 'farm'));
  await settle();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const pending = client.request(Methods.RUN_REVIEW_VISUAL_CLAIM, { runId: 'fixture-run' }, null);
  void pending.then(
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
  assert.equal(settled, false);
  socket.response(socket.sent.at(-1)!.id, { receipt: 'saved-once' });
  assert.deepEqual(await pending, { receipt: 'saved-once' });
  const interrupted = assert.rejects(
    client.request(Methods.RUN_REVIEW_VISUAL_CLAIM, {}, null),
    /disconnected/i,
  );
  client.disconnect();
  await interrupted;
});

// The held-connection clock reads backgroundPaused when the client reports the disconnect.
test(
  'a background pause is flagged before its disconnect and cleared before the reconnect',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { COMPANION_BACKGROUND_GRACE_MS, GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19778', { token: 'admin' });
    const seen: Array<{ state: string; paused: boolean }> = [];
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      client.onConnectionChange((state) => seen.push({ state, paused: client.backgroundPaused }));
      appStateListeners.forEach((listener) => listener('background'));
      t.mock.timers.tick(COMPANION_BACKGROUND_GRACE_MS);
      appStateListeners.forEach((listener) => listener('active'));
      assert.deepEqual(seen.slice(0, 2), [
        { state: 'disconnected', paused: true },
        { state: 'connecting', paused: false },
      ]);
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'brief background switches keep a healthy socket warm and probe it on return without reconnecting',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { COMPANION_BACKGROUND_GRACE_MS, GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19784', { token: 'admin' });
    const states: string[] = [];
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const opened = Socket.sockets.length;
      client.onConnectionChange((state) => states.push(state));
      const read = client.request('test.read', {}, 60_000);
      appStateListeners.forEach((listener) => listener('background'));
      t.mock.timers.tick(COMPANION_BACKGROUND_GRACE_MS - 1_000);
      assert.equal(client.backgroundPaused, false);
      assert.equal(socket.readyState, Socket.OPEN);
      appStateListeners.forEach((listener) => listener('active'));
      await settle();
      assert.equal(Socket.sockets.length, opened, 'brief switch keeps the open socket');
      assert.deepEqual(states, [], 'connection state never dropped');
      const ping = socket.sent.at(-1)!;
      assert.equal(ping.method, Methods.GATEWAY_PING, 'return probes liveness');
      socket.response(ping.id, { ok: true, serverTimeMs: Date.now() });
      const pending = socket.sent.find(({ method }) => method === 'test.read')!;
      socket.response(pending.id, { kept: true });
      assert.deepEqual(await read, { kept: true });
      // Grace timer must be cancelled so staying active past the window never pauses the socket.
      t.mock.timers.tick(COMPANION_BACKGROUND_GRACE_MS);
      assert.equal(client.backgroundPaused, false);
      assert.equal(socket.readyState, Socket.OPEN);
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'an OS socket close during the brief background grace window pauses without background retries',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19785', { token: 'admin' });
    try {
      client.connect();
      const first = Socket.sockets.at(-1)!;
      first.open();
      first.response(first.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const opened = Socket.sockets.length;
      appStateListeners.forEach((listener) => listener('background'));
      first.close(1006);
      assert.equal(client.backgroundPaused, true);
      assert.equal(client.connectionState, 'disconnected');
      t.mock.timers.tick(60_000);
      assert.equal(Socket.sockets.length, opened, 'no retry loop runs while backgrounded');
      appStateListeners.forEach((listener) => listener('active'));
      assert.equal(client.backgroundPaused, false);
      assert.equal(Socket.sockets.length, opened + 1);
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'person-session auth prep starts while openGatewaySocket() is still connecting',
  { timeout: 4000 },
  async () => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const grant = personGrant();
    let loadedBeforeOpen = false;
    const client = new GatewayClient('ws://localhost:19786', {
      sessionStorage: {
        load: async () => {
          const current = Socket.sockets.at(-1);
          if (current && current.readyState === Socket.CONNECTING) loadedBeforeOpen = true;
          return { session: grant.session, refreshToken: grant.refreshToken };
        },
        save: async () => {},
      },
      personSessionRequired: true,
    });
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      await settle();
      assert.equal(loadedBeforeOpen, true, 'session restore started before socket.open()');
      assert.equal(socket.sent.length, 0, 'no WS frame is sent before socket.open()');
      socket.open();
      await settle();
      assert.equal(socket.sent[0].method, Methods.AUTH_SESSION_REFRESH);
      socket.response(socket.sent[0].id, grant);
      await settle();
      assert.equal(socket.sent.at(-1)!.method, Methods.AUTH_CONNECT);
      socket.response(socket.sent.at(-1)!.id, auth('person-owner', 'farm', 'person'));
      await settle();
      assert.equal(client.connectionState, 'connected');
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'switching profiles while profile A binding read is pending never sends profile A refresh token to profile B',
  { timeout: 4000 },
  async () => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const baseA = personGrant();
    const baseB = personGrant();
    const grantA = {
      ...baseA,
      session: { ...baseA.session, id: '1'.repeat(32) },
      refreshToken: `fsr_${'1'.repeat(32)}_${'a'.repeat(43)}`,
    };
    const grantB = {
      ...baseB,
      session: { ...baseB.session, id: '2'.repeat(32) },
      refreshToken: `fsr_${'2'.repeat(32)}_${'b'.repeat(43)}`,
    };
    let releaseSecondLoadA!: () => void;
    let enteredSecondLoadA!: () => void;
    const secondLoadEntered = new Promise<void>((resolve) => {
      enteredSecondLoadA = resolve;
    });
    let loadCallsA = 0;
    const client = new GatewayClient('ws://localhost:19787', {
      sessionStorage: {
        load: async () => {
          loadCallsA++;
          if (loadCallsA === 2) {
            enteredSecondLoadA();
            await new Promise<void>((resolve) => {
              releaseSecondLoadA = resolve;
            });
          }
          return { session: grantA.session, refreshToken: grantA.refreshToken };
        },
        save: async () => {},
      },
      personSessionRequired: true,
    });
    try {
      client.connect();
      await secondLoadEntered;
      await client.setConnection(
        'ws://localhost:19788',
        {
          sessionStorage: {
            load: async () => ({ session: grantB.session, refreshToken: grantB.refreshToken }),
            save: async () => {},
          },
          personSessionRequired: true,
        },
        true,
      );
      const socketB = Socket.sockets.at(-1)!;
      releaseSecondLoadA();
      await settle();
      socketB.open();
      await settle();
      const refreshes = socketB.sent.filter((f) => f.method === Methods.AUTH_SESSION_REFRESH);
      assert.equal(refreshes.length, 1);
      assert.deepEqual(refreshes[0].params, { refreshToken: grantB.refreshToken });
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'reconnecting during a delayed grant save sends only one auth.connect on the replacement socket',
  { timeout: 4000 },
  async () => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const grant = personGrant();
    let releaseSave!: () => void;
    const client = new GatewayClient('ws://localhost:19789', {
      sessionStorage: {
        load: async () => ({ session: grant.session, refreshToken: grant.refreshToken }),
        save: () =>
          new Promise<void>((resolve) => {
            releaseSave = resolve;
          }),
      },
      personSessionRequired: true,
    });
    try {
      client.connect();
      const first = Socket.sockets.at(-1)!;
      first.open();
      await settle();
      first.response(first.sent[0].id, grant);
      await settle();
      client.reconnect();
      const second = Socket.sockets.at(-1)!;
      second.open();
      await settle();
      releaseSave();
      await settle();
      await settle();
      const authConnects = second.sent.filter((f) => f.method === Methods.AUTH_CONNECT);
      assert.equal(authConnects.length, 1, 'stale attempt must not send a duplicate auth.connect');
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'policy revocation (1008) during the brief background grace window still clears authority and HTTP headers',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19790', { token: 'admin' });
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      appStateListeners.forEach((listener) => listener('background'));
      socket.close(1008);
      assert.equal(client.backgroundPaused, true);
      assert.equal(client.authenticatedPrincipal, null);
      assert.equal(client.workspaceAccess, 'none');
      assert.deepEqual(client.httpAuthHeaders, {});
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  'backgrounding during an unanswered wake ping pauses on retirement instead of opening a socket in the background',
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const { GATEWAY_WAKE_PING_DEADLINE_MS } = await import('@farmslot/protocol');
    const client = new GatewayClient('ws://localhost:19791', { token: 'admin' });
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
      const opened = Socket.sockets.length;
      client.wake();
      assert.equal(socket.sent.at(-1)!.method, Methods.GATEWAY_PING);
      appStateListeners.forEach((listener) => listener('background'));
      t.mock.timers.tick(GATEWAY_WAKE_PING_DEADLINE_MS + 1_000);
      await settle();
      assert.equal(client.backgroundPaused, true);
      assert.equal(client.connectionState, 'disconnected');
      assert.equal(
        Socket.sockets.length,
        opened,
        'must not open a replacement socket while backgrounded',
      );
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

// iOS reports 'inactive' for Control Center, a Face ID sheet, a banner and the app switcher.
test(
  "'inactive' keeps the open socket and its requests; returning probes it without a reconnect",
  { timeout: 4000 },
  async () => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19782', { token: 'admin' });
    const states: string[] = [];
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      const opened = Socket.sockets.length;
      client.onConnectionChange((state) => states.push(state));
      const read = client.request('test.read', {}, 60_000);
      appStateListeners.forEach((listener) => listener('inactive'));
      assert.equal(client.backgroundPaused, false);
      assert.equal(socket.readyState, Socket.OPEN);
      appStateListeners.forEach((listener) => listener('active'));
      await settle();
      assert.equal(Socket.sockets.length, opened, 'no new socket');
      assert.deepEqual(states, [], 'the connection state never moved');
      assert.equal(socket.sent.at(-1)!.method, Methods.GATEWAY_PING, 'the return probes the link');
      const pending = socket.sent.find(({ method }) => method === 'test.read')!;
      socket.response(pending.id, { kept: true });
      assert.deepEqual(await read, { kept: true });
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

test(
  "real 'background' past the grace window closes the socket, even after 'inactive', and 'active' opens exactly one",
  { timeout: 4000 },
  async (t) => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { COMPANION_BACKGROUND_GRACE_MS, GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19783', { token: 'admin' });
    try {
      client.connect();
      const first = Socket.sockets.at(-1)!;
      first.open();
      first.response(first.sent[0].id, auth('admin', 'farm'));
      await settle();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const opened = Socket.sockets.length;
      for (const state of ['inactive', 'background'] as const)
        appStateListeners.forEach((listener) => listener(state));
      assert.equal(first.readyState, Socket.OPEN, 'still within the brief grace window');
      t.mock.timers.tick(COMPANION_BACKGROUND_GRACE_MS);
      assert.equal(first.readyState, 3);
      assert.equal(client.backgroundPaused, true);
      assert.equal(client.connectionState, 'disconnected');
      for (const state of ['inactive', 'active'] as const)
        appStateListeners.forEach((listener) => listener(state));
      assert.equal(client.backgroundPaused, false);
      assert.equal(Socket.sockets.length, opened + 1);
      const second = Socket.sockets.at(-1)!;
      second.open();
      second.response(second.sent[0].id, auth('admin', 'farm'));
      await settle();
      assert.equal(client.connectionState, 'connected');
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

// A slot voice draft resets the input line from onSent: a send refused before its frame is
// written keeps the typed text; a written one clears it even if the gateway then refuses it.
test(
  'onSent runs once the frame is written, and never for a request refused before that',
  { timeout: 4000 },
  async () => {
    const original = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: Socket });
    const { GatewayClient } = await import('./gateway-client');
    const client = new GatewayClient('ws://localhost:19781', { token: 'admin' });
    const params = { slotId: 'mmt-3', data: 'make deploy\r' };
    try {
      client.connect();
      const socket = Socket.sockets.at(-1)!;
      socket.open();
      socket.response(socket.sent[0].id, auth('admin', 'farm'));
      await settle();
      const written: string[] = [];
      const answered = client.request(Methods.TERMINAL_INPUT, params, undefined, {
        onSent: () => written.push(socket.sent.at(-1)!.method),
      });
      await settle();
      assert.deepEqual(written, [Methods.TERMINAL_INPUT]);
      socket.failure(socket.sent.at(-1)!.id, { code: 'FORBIDDEN', message: 'No access' });
      await assert.rejects(answered, /No access/);
      assert.equal(written.length, 1);

      const refused: string[] = [];
      const { send } = socket;
      socket.send = () => {
        throw new Error('WebSocket closed before the message was sent');
      };
      await assert.rejects(
        client.request(Methods.TERMINAL_INPUT, params, 50, {
          onSent: () => refused.push('by the socket'),
        }),
        /before the message was sent/,
      );
      socket.send = send;

      socket.close(1006);
      await assert.rejects(
        client.request(Methods.TERMINAL_INPUT, params, 50, {
          onSent: () => refused.push(Methods.TERMINAL_INPUT),
        }),
      );
      assert.deepEqual(refused, []);
      assert.equal(written.length, 1);
    } finally {
      client.disconnect();
      Object.assign(globalThis, { WebSocket: original });
    }
  },
);

/**
 * Types `make deploy` through the worker hook on a gateway that numbers input as instance gw1,
 * closes the socket after the frame went out, and reconnects to `nextInstance`. `durable`: both
 * gateways keep the record on the pane.
 */
async function lostReplyThenReconnect(
  t: TestContext,
  nextInstance: string,
  durable: boolean,
  nextDurable = durable,
) {
  const original = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19779', { token: 'admin' });
  const numbered = (instance: string, keepsRecords = durable) => ({
    ...auth('admin', 'farm'),
    capabilities: {
      ...auth('admin', 'farm').capabilities,
      terminalInputSequence: { instance, durable: keepsRecords },
    },
  });
  const connection = { activeProfileId: 'arthur-lan', principalId: 'arthur' };
  const hook = mountHook<[typeof client, { nodeId: string; session: string; target: string }]>(
    new URL('../features/terminal/use-worker-terminal-input.ts', import.meta.url),
    'useWorkerTerminalInput',
    {
      '@farmslot/protocol': { Methods },
      '../../lib/terminal-input-queue': inputQueue,
      '../../store/connection': {
        useConnectionStore: Object.assign(
          (select: (state: typeof connection) => unknown) => select(connection),
          { getState: () => connection },
        ),
      },
    },
  );
  const cleanup = () => {
    hook.cleanup();
    client.disconnect();
    Object.assign(globalThis, { WebSocket: original });
  };
  try {
    client.connect();
    const first = Socket.sockets.at(-1)!;
    first.open();
    first.response(first.sent[0].id, numbered('gw1'));
    await settle();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { write } = hook.render(client, {
      nodeId: 'mini',
      session: 'mmt-3',
      target: '%19',
    }) as { write: (data: string) => Promise<void> };
    const typed = write('make deploy\r');
    // Handled here so a drop during the reconnect waits for the test's own assertion.
    typed.catch(() => undefined);
    await settle();
    const sent = first.sent.find((frame) => frame.method === Methods.TERMINAL_WORKER_INPUT)!;
    first.close(1006);
    await settle();
    t.mock.timers.tick(1_000);
    await settle();
    const second = Socket.sockets.at(-1)!;
    assert.notEqual(second, first);
    second.open();
    second.response(second.sent[0].id, numbered(nextInstance, nextDurable));
    await settle();
    // The queue retried while the socket was down; let its backoff run out.
    for (let step = 0; step < 8; step++) {
      t.mock.timers.tick(1_000);
      await settle();
    }
    return { sent, second, typed, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// A socket close after the frame went out: the capability is gone by the time the request fails,
// so the safety of a resend must come from the gateway that received the frame. The pane records
// each number it was typed, so a restarted gateway drops the repeat as the same one would.
for (const [nextInstance, durable, gateway] of [
  ['gw1', false, 'the same gateway'],
  ['gw2', true, 'a restarted gateway that keeps records on the pane'],
] as const)
  test(
    `worker keys cut off by a socket close are resent with the same number to ${gateway}`,
    { timeout: 4000 },
    async (t) => {
      const run = await lostReplyThenReconnect(t, nextInstance, durable);
      try {
        const resent = run.second.sent.find(
          (frame) => frame.method === Methods.TERMINAL_WORKER_INPUT,
        )!;
        assert.deepEqual(resent.params, run.sent.params, 'same keys, same stream and number');
        run.second.response(resent.id, { sent: true });
        await run.typed;
      } finally {
        run.cleanup();
      }
    },
  );

// A gateway from before pane records (#1667) kept them in its process: after its restart the
// batch may already be in the pane, so it is dropped with a message instead of typed twice.
test(
  'worker keys cut off by a socket close are dropped when a gateway without durable records restarted',
  { timeout: 4000 },
  async (t) => {
    const run = await lostReplyThenReconnect(t, 'gw2', false);
    try {
      assert.equal(
        run.second.sent.some((frame) => frame.method === Methods.TERMINAL_WORKER_INPUT),
        false,
      );
    } finally {
      run.cleanup();
    }
    await assert.rejects(run.typed, inputQueue.TerminalInputMaybeTypedError);
  },
);

// Rolled back to a gateway that keeps records in memory: it has none of the durable gateway's.
test(
  'worker keys cut off by a socket close are dropped when the gateway rolled back to memory records',
  { timeout: 4000 },
  async (t) => {
    const run = await lostReplyThenReconnect(t, 'gw2', true, false);
    try {
      assert.equal(
        run.second.sent.some((frame) => frame.method === Methods.TERMINAL_WORKER_INPUT),
        false,
      );
    } finally {
      run.cleanup();
    }
    await assert.rejects(run.typed, inputQueue.TerminalInputMaybeTypedError);
  },
);

test('native network wakes recover a dropped socket and preserve its configured identity', async (t) => {
  const original = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19778', { token: 'fixture' });
  t.after(() => {
    client.disconnect();
    Object.assign(globalThis, { WebSocket: original });
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  client.connect();
  const first = Socket.sockets.at(-1)!;
  first.open();
  first.response(first.sent[0].id, auth('fixture', 'farm'));
  await settle();
  first.close();
  client.wake();
  client.wake();
  const next = Socket.sockets.at(-1)!;
  assert.notEqual(next, first);
  next.open();
  next.response(next.sent[0].id, auth('fixture', 'farm'));
  await settle();
  assert.equal(client.connectionState, 'connected');
  assert.equal(client.authenticatedPrincipal?.id, 'fixture');
  assert.equal(client.workspaceAccess, 'farm');
});

test('native wake and backoff never bypass an authentication refusal', async (t) => {
  const original = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const client = new GatewayClient('ws://localhost:19778', { token: 'fixture' });
  t.after(() => {
    client.disconnect();
    Object.assign(globalThis, { WebSocket: original });
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  client.connect();
  const socket = Socket.sockets.at(-1)!;
  socket.open();
  const refusal: ResponseFrame = {
    type: 'res',
    id: socket.sent[0].id,
    ok: false,
    error: { code: 'AUTH_FAILED', message: 'Credential refused' },
  };
  socket.onmessage?.({ data: JSON.stringify(refusal) });
  await settle();
  const count = Socket.sockets.length;
  client.wake();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(Socket.sockets.length, count);
  assert.equal(client.recoveryEnabled, false);
  assert.equal(client.workspaceAccess, 'none');
});

test('profile setup finishes its previous credential write before retry or network wake can connect', async (t) => {
  const original = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const grant = personGrant();
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const client = new GatewayClient('ws://localhost:19777', {
    sessionStorage: {
      load: async () => ({ session: grant.session, refreshToken: grant.refreshToken }),
      save: async () => {
        entered();
        await held;
      },
    },
    personSessionRequired: true,
  });
  let switching: Promise<void> | undefined;
  t.after(async () => {
    release();
    await switching;
    client.disconnect();
    Object.assign(globalThis, { WebSocket: original });
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  client.connect();
  const old = Socket.sockets.at(-1)!;
  old.open();
  await settle();
  old.response(old.sent.at(-1)!.id, grant);
  await writing;
  switching = client.setConnection(
    'ws://localhost:19778',
    {
      sessionStorage: {
        load: async () => ({ session: grant.session, refreshToken: grant.refreshToken }),
        save: async () => {},
      },
      personSessionRequired: true,
    },
    true,
  );
  await settle();
  const count = Socket.sockets.length;
  appStateListeners.forEach((listener) => listener('background'));
  appStateListeners.forEach((listener) => listener('active'));
  client.wake();
  t.mock.timers.tick(1001);
  await settle();
  assert.equal(
    Socket.sockets.length,
    count,
    'a selected profile must be ready before reconnecting',
  );
  release();
  await switching;
  const selected = Socket.sockets.at(-1)!;
  assert.notEqual(selected, old);
  selected.open();
  await settle();
  selected.response(selected.sent.at(-1)!.id, personGrant());
  await settle();
  selected.response(selected.sent.at(-1)!.id, auth('person-owner', 'native', 'person'));
  await settle();
  assert.equal(client.connectionState, 'connected');
});

test('saved native sessions recover with backoff after a temporary AUTH_RATE_LIMITED', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  const { GatewayClient } = await import('./gateway-client');
  const grant = personGrant();
  const client = new GatewayClient('ws://localhost:19777', {
    sessionStorage: {
      load: async () => ({ session: grant.session, refreshToken: grant.refreshToken }),
      save: async () => {},
    },
    personSessionRequired: true,
  });
  t.after(() => {
    client.disconnect();
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  client.connect();
  const first = Socket.sockets.at(-1)!;
  first.open();
  await settle();
  assert.equal(first.sent.at(-1)!.method, Methods.AUTH_SESSION_REFRESH);
  first.failure(first.sent.at(-1)!.id, {
    code: 'AUTH_RATE_LIMITED',
    message: 'Too many sign-in attempts. Try again shortly.',
  });
  await settle();
  assert.equal(client.connectionState, 'disconnected');
  assert.equal(client.recoveryEnabled, true);
  t.mock.timers.tick(1000);
  await settle();
  const retry = Socket.sockets.at(-1)!;
  assert.notEqual(retry, first);
  retry.open();
  await settle();
  assert.equal(retry.sent.at(-1)!.method, Methods.AUTH_SESSION_REFRESH);
  retry.response(retry.sent.at(-1)!.id, personGrant());
  await settle();
  retry.response(retry.sent.at(-1)!.id, auth('person-owner', 'farm', 'person'));
  await settle();
  assert.equal(client.connectionState, 'connected');
  assert.equal(client.authenticatedPrincipal?.id, 'person-owner');
});
