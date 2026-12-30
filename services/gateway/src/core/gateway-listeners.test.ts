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

async function start(t: TestContext, host: string | undefined) {
  const attached: Server[] = [];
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
  const httpServer = createServer(requestHandler);
  let loopback: Server | undefined;
  t.after(() => {
    httpServer.close();
    loopback?.close();
    clearGatewayListenAddressForTests();
  });
  loopback = await startGatewayListeners({
    httpServer,
    requestHandler,
    attachWebSocket: (server) => attached.push(server as Server),
    host,
    port: 0,
  });
  return { port: (httpServer.address() as AddressInfo).port, loopback, attached, warnings };
}

test('a bind on every interface without TLS is reported at startup and by doctor', async (t) => {
  const { loopback, warnings } = await start(t, undefined);
  assert.equal(loopback, undefined);
  assert.match(warnings.join('\n'), /\[security\] ws:\/\/.* without TLS/u);
  const listen = getGatewayListenSnapshot();
  assert.ok(listen);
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
  const { loopback, attached, warnings } = await start(t, '127.0.0.1');
  assert.equal(loopback, undefined);
  assert.deepEqual([attached.length, warnings.length], [0, 0]);
});

const remoteInterface = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && !entry.internal && entry.family === 'IPv4')?.address;

test(
  'a bind on one interface keeps loopback clients working',
  { skip: remoteInterface ? false : 'this host has no network interface' },
  async (t) => {
    const { port, loopback, attached, warnings } = await start(t, remoteInterface);
    assert.deepEqual(attached, [loopback]);
    for (const host of [remoteInterface, '127.0.0.1'])
      assert.equal(await (await fetch(`http://${host}:${port}/`)).text(), 'ok');
    assert.equal(getGatewayListenSnapshot()?.host, remoteInterface);
    assert.deepEqual(warnings, []);
  },
);

test('only a wildcard bind without TLS is exposed', () => {
  for (const host of ['0.0.0.0', '::', '[::]'])
    assert.ok(plaintextExposureWarning({ host, port: 7777 }), host);
  for (const host of ['127.0.0.1', '100.64.0.1'])
    assert.equal(plaintextExposureWarning({ host, port: 7777 }), null, host);
  assert.equal(plaintextExposureWarning({ host: '0.0.0.0', port: 7777, tlsPort: 7778 }), null);
});
