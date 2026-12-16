import assert from 'node:assert/strict';
import test from 'node:test';

import { hostAddressSpace, localNetworkTarget } from './local-network-access-check.js';

test('hostAddressSpace classifies loopback, private, Tailscale and public hosts', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', 'app.localhost']) {
    assert.equal(hostAddressSpace(host), 'loopback', host);
  }
  for (const host of [
    '192.168.1.5',
    '10.0.0.2',
    '172.20.1.1',
    '100.101.1.2',
    'mini.tail1.ts.net',
  ]) {
    assert.equal(hostAddressSpace(host), 'local', host);
  }
  for (const host of ['farmslot.io', '8.8.8.8', '100.128.0.1', '172.32.0.1']) {
    assert.equal(hostAddressSpace(host), null, host);
  }
});

test('localNetworkTarget gates only a public https page reaching a private gateway', () => {
  const hosted = { protocol: 'https:', hostname: 'farmslot.io' };
  assert.equal(localNetworkTarget('wss://mini.tail1.ts.net:7778/ws', hosted), 'local');
  assert.equal(localNetworkTarget('wss://localhost:7778/ws', hosted), 'loopback');
  assert.equal(localNetworkTarget('wss://gw.example.com/ws', hosted), null);
  // Pages already on a private origin (local UI, LAN-served CC) are not crossing inward.
  assert.equal(
    localNetworkTarget('ws://localhost:7777/ws', { protocol: 'http:', hostname: 'localhost' }),
    null,
  );
  assert.equal(
    localNetworkTarget('wss://192.168.1.5:7778/ws', { protocol: 'https:', hostname: 'mini.local' }),
    null,
  );
});
