import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { type FakeGateway, installFakeGateway } from './testing/fake-gateway.js';

const TAILNET = 'wss://mini.tail1.ts.net:7778/ws';
const LOOPBACK = 'wss://localhost:7778/ws';

// The real GatewayClient over the fake gateway socket: a hosted https page with a MagicDNS
// candidate awaiting permission and a granted loopback candidate whose socket then closes.
let fake: FakeGateway;
let clientModule: typeof import('./gateway-client.js');
const restore: Array<() => Promise<void> | void> = [];
// Fake globals and the (slow to transpile) client module load once, outside the timed test.
before(async () => {
  fake = installFakeGateway({ after: (fn) => restore.push(fn) });
  Object.assign(globalThis.location, {
    protocol: 'https:',
    hostname: 'farmslot.io',
    host: 'farmslot.io',
  });
  clientModule = await import('./gateway-client.js');
});
after(async () => {
  for (const fn of restore) await fn();
});

test('a mounted listener sees the permission action on the disconnect that fails loopback', async (t) => {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      token: 'fixture',
      gateways: [{ url: TAILNET }, { url: LOOPBACK }],
    }),
  ).toString('base64url');
  globalThis.location.hash = `#doctor?connect=${payload}`;

  const { GatewayClient, gateway } = clientModule;
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  // Settled up front, as the lazy permission check would: no Permissions API in this runtime.
  const gate = await client.localNetwork.load();
  assert.ok(gate, 'an https page loads the gate');
  gate.states.set(TAILNET, 'prompt');
  gate.states.set(LOOPBACK, 'granted');

  const seen: Array<[string, string | null]> = [];
  client.onConnectionChange((state) => seen.push([state, client.localNetwork.held()]));
  const connected = new Promise<void>((resolve) =>
    client.onConnectionChange((state) => {
      if (state === 'connected') resolve();
    }),
  );
  client.connect();
  await connected;
  assert.equal(fake.sockets.at(-1)?.url, LOOPBACK, 'fails over past the held MagicDNS URL');

  // The loopback socket closes (another tailnet device, or this gateway restarting).
  fake.restart();
  const disconnect = seen.find(([state]) => state === 'disconnected');
  assert.deepEqual(disconnect, ['disconnected', 'prompt'], 'the prompt never misses the failure');
  assert.equal(client.recoveryEnabled, true, 'a permitted candidate keeps auto-reconnect on');
  assert.equal(client.localNetwork.choose(client.gatewayUrl), LOOPBACK);
});

test('a password submitted with both endpoints permitted stays on its endpoint and signs in', async (t) => {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, token: 'fixture', gateways: [{ url: TAILNET }, { url: LOOPBACK }] }),
  ).toString('base64url');
  globalThis.location.hash = `#doctor?connect=${payload}`;
  const { GatewayClient, gateway } = clientModule;
  const client = new GatewayClient();
  t.after(() => {
    client.disconnect();
    gateway.disconnect();
  });
  const gate = await client.localNetwork.load();
  assert.ok(gate);
  gate.states.set(TAILNET, 'granted');
  gate.states.set(LOOPBACK, 'granted');
  const sessionId = '5'.repeat(32);
  const now = Date.now();
  fake.responseForRequest = (request) =>
    request.method === 'auth.session.exchange'
      ? {
          payload: {
            accessToken: `fsa_${sessionId}_${'a'.repeat(43)}`,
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
          },
        }
      : undefined;
  t.after(() => {
    fake.responseForRequest = undefined;
    fake.authPayload = undefined;
  });
  // Bounded: a regression must fail with its reason, never hang the suite.
  const connected = () =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        stop();
        reject(new Error(`not connected: ${client.authError?.message ?? client.connectionState}`));
      }, 3000);
      const stop = client.onConnectionChange((state) => {
        if (state !== 'connected') return;
        clearTimeout(timer);
        stop();
        resolve();
      });
    });
  const first = connected();
  client.connect();
  await first;
  assert.equal(client.gatewayUrl, TAILNET);

  // Submitting a password closes the socket on purpose: that is not an endpoint failure.
  fake.authPayload = {
    ok: true,
    authMode: 'token',
    capabilities: {},
    principal: { id: 'owner', subjectKind: 'person', displayName: 'Owner', roles: [] },
  };
  const signedIn = connected();
  await client.signIn('hosted password');
  client.connect();
  await signedIn;
  assert.equal(gate.failures.has(TAILNET), false, 'deliberate close is no failure');
  assert.equal(client.gatewayUrl, TAILNET, 'the bound endpoint is kept');
  assert.equal(fake.sockets.at(-1)?.url, TAILNET);
  assert.ok(fake.requests.some((request) => request.method === 'auth.session.exchange'));
  assert.equal(client.authError, null);
});
