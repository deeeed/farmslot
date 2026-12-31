import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';

import { WebSocketServer } from 'ws';

import { resourceIdentityStorageKey } from '@farmslot/local-store';

import { installFakeGateway } from './testing/fake-gateway.js';
import type { GatewayClient } from './gateway-client.js';
import {
  browserGatewayProfiles,
  GATEWAY_PROFILES_KEY,
  gatewayProfiles,
  openGatewayState,
} from './gateway-profiles.js';
import { documentOwnsGatewayState, GATEWAY_STATE_OWNER_KEY } from './gateway-state-scope.js';
import {
  GATEWAY_PASSWORD_STORAGE_KEY,
  GATEWAY_SIGNED_OUT_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_TOKEN_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
} from './gateway-url.js';
import { CommandCenterPersonSessionStorage } from './person-session-storage.js';

const nativeWebSocket = globalThis.WebSocket;
const A = 'ws://127.0.0.1:18101/ws';
const B = 'ws://127.0.0.1:18102/ws';
const PANES = 'farmslot:split-view:slots';

/** Browser globals with in-memory storage, on gateway A with a saved service credential. */
function browserOnA(t: TestContext, url = A): Map<string, string> {
  const { store } = installFakeGateway(t);
  store.set(GATEWAY_URL_STORAGE_KEY, url);
  store.set(GATEWAY_SOURCE_STORAGE_KEY, 'stored');
  store.set(GATEWAY_TOKEN_STORAGE_KEY, 'token-a');
  store.set(PANES, '["slot-of-a"]');
  openGatewayState();
  return store;
}

function followConnectLink(payload: object): void {
  location.hash = `#doctor?connect=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

test('a single-gateway browser lists its gateway and saves nothing until one is added', async (t) => {
  const store = browserOnA(t);
  assert.deepEqual(await browserGatewayProfiles.list(), {
    activeProfileId: A,
    profiles: [{ id: A, name: '127.0.0.1:18101', url: A }],
  });
  assert.equal(store.has(GATEWAY_PROFILES_KEY), false);
  await browserGatewayProfiles.add(' Remote ', 'https://farm.example');
  await browserGatewayProfiles.rename(A, 'macpro');
  assert.deepEqual((await browserGatewayProfiles.list()).profiles, [
    { id: A, name: 'macpro', url: A },
    { id: 'wss://farm.example/ws', name: 'Remote', url: 'wss://farm.example/ws' },
  ]);
  assert.doesNotMatch(store.get(GATEWAY_PROFILES_KEY) ?? '', /token-a/);
});

test('an address with credentials, a duplicate and an insecure address on HTTPS are refused', async (t) => {
  browserOnA(t);
  const add = (url: string, name = 'B') => browserGatewayProfiles.add(name, url);
  await assert.rejects(add(B, ' '), /gateway name/);
  await assert.rejects(add('farm'), /gateway address/);
  await assert.rejects(add('ftp://farm.example'), /must start with/);
  await assert.rejects(add('wss://me:secret@farm.example/ws'), /without credentials/);
  await assert.rejects(add('wss://farm.example/ws?token=x'), /without credentials/);
  await assert.rejects(add('http://127.0.0.1:18101'), /already saved as/);
  location.protocol = 'https:';
  await assert.rejects(add(B), /must use wss/);
});

test('switching puts away the credential, sign-out marker and panes, and brings them back', async (t) => {
  const store = browserOnA(t);
  store.set(GATEWAY_PASSWORD_STORAGE_KEY, 'legacy-password');
  await browserGatewayProfiles.add('B', B);
  await browserGatewayProfiles.activate(B);
  assert.equal(store.get(GATEWAY_URL_STORAGE_KEY), B);
  assert.equal(store.has(GATEWAY_TOKEN_STORAGE_KEY), false);
  assert.equal(store.has(PANES), false);
  assert.equal((await browserGatewayProfiles.list()).activeProfileId, B);
  // This document still serves A, so its late writes must not reach what B reads.
  assert.equal(documentOwnsGatewayState(), false);

  openGatewayState();
  store.set(GATEWAY_SIGNED_OUT_STORAGE_KEY, 'true');
  await browserGatewayProfiles.activate(A);
  assert.equal(store.get(GATEWAY_TOKEN_STORAGE_KEY), 'token-a');
  assert.equal(store.get(PANES), '["slot-of-a"]');
  assert.equal(store.has(GATEWAY_SIGNED_OUT_STORAGE_KEY), false);
  assert.doesNotMatch(JSON.stringify([...store]), /legacy-password/);
});

test('a refused write leaves the browser on its gateway with its credential', async (t) => {
  const store = browserOnA(t);
  await browserGatewayProfiles.add('B', B);
  const before = new Map(store);
  t.mock.method(localStorage, 'setItem', (key: string, value: string) => {
    if (key === GATEWAY_URL_STORAGE_KEY && value === B) throw new Error('quota exceeded');
    store.set(key, value);
  });
  await assert.rejects(browserGatewayProfiles.activate(B), /quota exceeded/);
  assert.deepEqual(new Map([...store].sort()), new Map([...before].sort()));
});

test('a connect link to another gateway never finds the previous credential', async (t) => {
  const store = browserOnA(t);
  followConnectLink({ url: B });
  openGatewayState();
  assert.equal(store.has(GATEWAY_TOKEN_STORAGE_KEY), false);
  const { activeProfileId, profiles } = await browserGatewayProfiles.list();
  assert.equal(activeProfileId, B);
  assert.deepEqual(profiles.map(({ url }) => url).sort(), [A, B]);
  location.hash = '';
  await browserGatewayProfiles.activate(A);
  assert.equal(store.get(GATEWAY_TOKEN_STORAGE_KEY), 'token-a');
});

test('a connect link that joins two gateways gets neither credential and loses none', async (t) => {
  const store = browserOnA(t);
  const other = 'ws://127.0.0.1:18103/ws';
  await browserGatewayProfiles.add('B', B);
  await browserGatewayProfiles.activate(B);
  openGatewayState();
  store.set(GATEWAY_TOKEN_STORAGE_KEY, 'token-b');
  await browserGatewayProfiles.add('Other', other);
  await browserGatewayProfiles.activate(other);
  openGatewayState();

  followConnectLink({ gateways: [A, B] });
  openGatewayState();
  assert.equal(store.has(GATEWAY_TOKEN_STORAGE_KEY), false);
  location.hash = '';
  await browserGatewayProfiles.activate(other);
  openGatewayState();
  for (const [url, token] of [
    [A, 'token-a'],
    [B, 'token-b'],
  ]) {
    await browserGatewayProfiles.activate(url);
    openGatewayState();
    assert.equal(store.get(GATEWAY_TOKEN_STORAGE_KEY), token);
  }
});

test('a connect link cannot send a saved credential to an address it adds', async (t) => {
  const store = browserOnA(t);
  await browserGatewayProfiles.add('B', B);
  await browserGatewayProfiles.activate(B);
  openGatewayState();
  followConnectLink({ gateways: ['ws://unknown.example/ws', A] });
  openGatewayState();
  assert.equal(store.has(GATEWAY_TOKEN_STORAGE_KEY), false);
});

test('the first start after an update already separates a connect link from the saved gateway', (t) => {
  const { store } = installFakeGateway(t);
  store.set(GATEWAY_URL_STORAGE_KEY, A);
  store.set(GATEWAY_TOKEN_STORAGE_KEY, 'token-a');
  followConnectLink({ url: B });
  openGatewayState();
  assert.equal(store.has(GATEWAY_TOKEN_STORAGE_KEY), false);
  assert.equal(store.get(GATEWAY_STATE_OWNER_KEY), B);
});

test('one gateway with several addresses keeps its credential when it fails over', (t) => {
  const store = browserOnA(t);
  store.set('farmslot.gateway.candidates', JSON.stringify([B, A]));
  store.set(GATEWAY_URL_STORAGE_KEY, B);
  openGatewayState();
  assert.equal(store.get(GATEWAY_TOKEN_STORAGE_KEY), 'token-a');
  assert.equal(store.has(GATEWAY_PROFILES_KEY), false);
});

test('removing a gateway forgets its device session and credential, and never the current one', async (t) => {
  const store = browserOnA(t);
  const session = {
    refreshToken: `fsr_${'a'.repeat(32)}_${'b'.repeat(43)}`,
    session: {
      id: 'a'.repeat(32),
      principalId: 'person',
      principalGeneration: 0,
      deviceName: 'Browser',
      deviceKind: 'command-center' as const,
      createdAt: '2026-11-16T00:00:00.000Z',
      lastRefreshedAt: '2026-11-16T00:00:00.000Z',
      refreshExpiresAt: '2027-11-16T00:00:00.000Z',
      revokedAt: null,
    },
  };
  await browserGatewayProfiles.add('B', B);
  await new CommandCenterPersonSessionStorage([B]).save(session);
  await new CommandCenterPersonSessionStorage([A]).save(null);
  await browserGatewayProfiles.activate(B);
  await assert.rejects(browserGatewayProfiles.remove(B), /Switch to another gateway/);
  openGatewayState();
  await browserGatewayProfiles.remove(A);
  assert.doesNotMatch(JSON.stringify([...store]), /token-a|18101/);
  assert.deepEqual(await new CommandCenterPersonSessionStorage([B]).load(), session);
});

test('removing a gateway in the Desktop app also forgets what its page kept', async (t) => {
  const { store } = installFakeGateway(t);
  let profiles = [A, B].map((url) => ({ id: url, name: url, url, rememberMe: true }));
  const parked = `farmslot.gateway.state:${B}`;
  store.set(parked, JSON.stringify({ [PANES]: '["slot-of-b"]' }));
  store.set(resourceIdentityStorageKey(B), '{}');
  const deleted: string[] = [];
  window.farmslotDesktop = {
    loadConnection: async () => null,
    saveConnection: async () => undefined,
    onResume: () => () => undefined,
    listProfiles: async () => ({ activeProfileId: A, profiles }),
    saveProfile: async () => B,
    renameProfile: async () => undefined,
    switchProfile: async () => undefined,
    deleteProfile: async (id: string) => {
      if (id === A) throw new Error('Switch to another gateway before removing this one.');
      deleted.push(id);
      profiles = profiles.filter((profile) => profile.id !== id);
    },
  };
  const desktop = gatewayProfiles();
  assert.ok(desktop);
  await assert.rejects(desktop.remove(A), /Switch to another gateway/);
  assert.equal(store.has(parked), true);
  await desktop.remove(B);
  assert.deepEqual(deleted, [B]);
  assert.equal(store.has(parked), false);
  assert.equal(store.has(resourceIdentityStorageKey(B)), false);
});

test('only a Desktop app with gateway windows offers one, and the page then knows which are open', async (t) => {
  installFakeGateway(t);
  assert.equal(browserGatewayProfiles.openWindow, undefined);
  const opened: string[] = [];
  const bridge = {
    loadConnection: async () => null,
    saveConnection: async () => undefined,
    onResume: () => () => undefined,
    listProfiles: async () => ({
      activeProfileId: 'a',
      profiles: [
        { id: 'a', name: 'dev', url: A },
        { id: 'b', name: 'mini', url: B },
      ],
      openProfileIds: ['b'],
    }),
    saveProfile: async () => 'b',
    renameProfile: async () => undefined,
    switchProfile: async () => undefined,
    deleteProfile: async () => undefined,
  };
  window.farmslotDesktop = bridge;
  assert.equal(gatewayProfiles()?.openWindow, undefined);
  window.farmslotDesktop = {
    ...bridge,
    openProfileWindow: async (id) => {
      opened.push(id);
    },
  };
  const desktop = gatewayProfiles();
  await desktop?.openWindow?.('b');
  assert.deepEqual(opened, ['b']);
  assert.deepEqual((await desktop?.list())?.openProfileIds, ['b']);
});

/** A real gateway socket on its own port that records every credential it is shown. */
async function listen(t: TestContext, principalId: string) {
  const tokens: unknown[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const { id, params } = JSON.parse(String(data));
      tokens.push(params.token);
      const principal = { id: principalId, subjectKind: 'service', displayName: principalId };
      const payload = {
        ok: true,
        authMode: 'token',
        capabilities: { workspaceAccess: 'farm' },
        principal: { ...principal, roles: [] },
      };
      socket.send(JSON.stringify({ type: 'res', id, ok: true, payload }));
    });
  });
  await once(server, 'listening');
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    server.close();
    await once(server, 'close');
  });
  const { port } = server.address() as AddressInfo;
  return { url: `ws://127.0.0.1:${port}/ws`, tokens, server };
}

function connected(client: GatewayClient): Promise<void> {
  return new Promise((resolve) => {
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    });
    client.connect();
  });
}

test('over real sockets, a switched browser shows each gateway only its own credential', async (t) => {
  const [a, b] = await Promise.all([listen(t, 'on-a'), listen(t, 'on-b')]);
  const store = browserOnA(t, a.url);
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: nativeWebSocket });
  const { GatewayClient, gateway } = await import('./gateway-client.js');
  gateway.disconnect();
  await browserGatewayProfiles.add('B', b.url);

  const open = async (token?: string) => {
    openGatewayState();
    if (token) store.set(GATEWAY_TOKEN_STORAGE_KEY, token);
    const client = new GatewayClient();
    t.after(() => client.disconnect());
    await connected(client);
    return client;
  };
  const onA = await open();
  assert.equal(onA.authenticatedPrincipalId, 'on-a');
  await browserGatewayProfiles.activate(b.url);
  onA.disconnect();
  assert.equal(onA.authenticatedPrincipalId, null);

  const first = await open();
  assert.equal(first.gatewayUrl, b.url);
  assert.equal(first.authenticatedPrincipalId, 'on-b');
  first.disconnect();
  const signedIn = await open('token-b');
  await browserGatewayProfiles.activate(a.url);
  signedIn.disconnect();
  const back = await open();
  assert.equal(back.authenticatedPrincipalId, 'on-a');

  assert.deepEqual(a.tokens, ['token-a', 'token-a']);
  assert.deepEqual(b.tokens, [undefined, 'token-b']);
});
