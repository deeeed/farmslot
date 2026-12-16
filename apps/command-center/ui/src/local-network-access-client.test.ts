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
  client.localNetwork.states.set(TAILNET, 'prompt');
  client.localNetwork.states.set(LOOPBACK, 'granted');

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
