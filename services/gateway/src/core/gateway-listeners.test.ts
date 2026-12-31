import assert from 'node:assert/strict';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import test, { type TestContext } from 'node:test';

import { plaintextExposureWarning } from '@farmslot/protocol';

import { gatewayListenChecks } from '../methods/gateway-doctor-listen.js';

import { startGatewayListeners } from './gateway-listeners.js';
import { clearGatewayListenAddressForTests, getGatewayListenSnapshot } from './listen-address.js';

const requestHandler: RequestListener = (_req, res) => res.end('ok');

async function start(
  t: TestContext,
  host: string | undefined,
  port = 0,
  httpServer = createServer(requestHandler),
) {
  const attached: Server[] = [];
  const wait = new AbortController();
  const warnings: string[] = [];
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  for (const name of ['FARMSLOT_GATEWAY_TLS_CERT', 'FARMSLOT_GATEWAY_TLS_KEY']) {
    const saved = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (saved !== undefined) process.env[name] = saved;
    });
  }
  t.after(() => {
    wait.abort();
    httpServer.close();
    for (const server of attached) server.close();
    clearGatewayListenAddressForTests();
  });
  await startGatewayListeners({
    httpServer,
    requestHandler,
    attachWebSocket: (server) => attached.push(server as Server),
    host,
    port,
    signal: wait.signal,
    onFatalError: (error) => assert.ifError(error),
  });
  const listen = getGatewayListenSnapshot();
  assert.ok(listen);
  return { listen, attached, warnings };
}

test('a bind on every interface without TLS is reported at startup and by doctor', async (t) => {
  const { listen, attached, warnings } = await start(t, undefined);
  assert.equal(attached.length, 0);
  assert.match(warnings.join('\n'), /\[security\] ws:\/\/.* without TLS/u);
  const checks = gatewayListenChecks(listen);
  assert.deepEqual(
    checks.map(({ id, warn }) => [id, warn]),
    [
      ['gateway-listen', false],
      ['gateway-plaintext', true],
    ],
  );
  assert.equal(gatewayListenChecks({ ...listen, tlsPort: 7778 }).length, 1);
});

test('a loopback bind opens one listener and warns about nothing', async (t) => {
  const { listen, attached, warnings } = await start(t, '127.0.0.1');
  assert.deepEqual(listen.listeners, [
    { host: '127.0.0.1', port: listen.port, tls: false, scope: 'loopback', state: 'listening' },
  ]);
  assert.deepEqual([attached.length, warnings.length], [0, 0]);
});

const remoteInterface = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && !entry.internal && entry.family === 'IPv4')?.address;

test(
  'a bind on one interface keeps loopback clients working',
  { skip: remoteInterface ? false : 'this host has no network interface' },
  async (t) => {
    const { listen, attached, warnings } = await start(t, remoteInterface);
    const { port } = listen;
    assert.equal(attached.length, 1);
    for (const host of [remoteInterface, '127.0.0.1'])
      assert.equal(await (await fetch(`http://${host}:${port}/`)).text(), 'ok');
    assert.equal(listen.host, remoteInterface);
    assert.deepEqual(
      listen.listeners?.map(({ host, state }) => [host, state]),
      [
        ['127.0.0.1', 'listening'],
        [remoteInterface, 'listening'],
      ],
    );
    assert.deepEqual(warnings, []);
  },
);

test(
  'a port taken on the remote interface fails startup',
  { skip: remoteInterface ? false : 'this host has no network interface' },
  async (t) => {
    const taken = createServer();
    t.after(() => taken.close());
    await new Promise<void>((resolve) => taken.listen(0, remoteInterface, resolve));
    const { port } = taken.address() as AddressInfo;
    await assert.rejects(start(t, remoteInterface, port), { code: 'EADDRINUSE' });
  },
);

test('a host that cannot resolve fails startup before loopback serves', async (t) => {
  await assert.rejects(start(t, 'no-such-host.invalid'));
  assert.equal(getGatewayListenSnapshot()?.listeners, undefined);
});

test(
  'an address that vanishes between the check and the bind is waited for',
  { skip: remoteInterface ? false : 'this host has no network interface' },
  async (t) => {
    const httpServer = createServer(requestHandler);
    const listen = httpServer.listen.bind(httpServer);
    t.mock.method(httpServer, 'listen', (port: number, _host: string, opened: () => void) =>
      listen(port, '203.0.113.7', opened),
    );
    const { listen: snapshot } = await start(t, remoteInterface, 0, httpServer);
    assert.deepEqual(
      snapshot.listeners?.map(({ state }) => state),
      ['listening', 'waiting'],
    );
  },
);

// TEST-NET-3 (RFC 5737): no machine has this address.
test('a missing remote address waits while loopback serves', async (t) => {
  const { listen, warnings } = await start(t, '203.0.113.7');
  assert.equal(await (await fetch(`http://127.0.0.1:${listen.port}/`)).text(), 'ok');
  assert.equal(listen.host, '203.0.113.7');
  assert.equal(listen.remotePairingAllowed, true);
  assert.deepEqual(
    listen.listeners?.map(({ host, state }) => [host, state]),
    [
      ['127.0.0.1', 'listening'],
      ['203.0.113.7', 'waiting'],
    ],
  );
  assert.equal(warnings.length, 1);
  assert.deepEqual(
    gatewayListenChecks(listen).map(({ id, warn }) => [id, warn]),
    [
      ['gateway-listen', false],
      ['gateway-listener', true],
    ],
  );
});

test('only a wildcard bind without TLS is exposed', () => {
  for (const host of ['0.0.0.0', '::', '[::]'])
    assert.ok(plaintextExposureWarning({ host, port: 7777 }), host);
  for (const host of ['127.0.0.1', '100.64.0.1'])
    assert.equal(plaintextExposureWarning({ host, port: 7777 }), null, host);
  assert.equal(plaintextExposureWarning({ host: '0.0.0.0', port: 7777, tlsPort: 7778 }), null);
});
