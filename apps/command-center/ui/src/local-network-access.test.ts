import assert from 'node:assert/strict';
import test from 'node:test';

import { LocalNetworkAccessGate, type LocalNetworkAccessState } from './local-network-access.js';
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

const HOSTED_PAGE = { protocol: 'https:', hostname: 'farmslot.io' };
const TAILNET = 'wss://mini.tail1.ts.net:7778/ws';
const LOOPBACK = 'wss://localhost:7778/ws';

function gateWith(states: Record<string, LocalNetworkAccessState>) {
  const urls = Object.keys(states);
  const gate = new LocalNetworkAccessGate(
    () => undefined,
    () => urls,
    HOSTED_PAGE,
  );
  // Settled up front: no lazy permission check runs.
  for (const [url, state] of Object.entries(states)) gate.settle(url, state);
  return gate;
}

test('a second tailnet device: unreachable loopback surfaces the prompt for MagicDNS', () => {
  const gate = gateWith({ [TAILNET]: 'prompt', [LOOPBACK]: 'granted' });
  assert.equal(gate.choose(TAILNET), LOOPBACK);
  assert.equal(gate.held(), null);
  // Loopback is granted but the gateway runs on another host: the socket fails.
  gate.failed(LOOPBACK);
  assert.equal(gate.choose(LOOPBACK), null);
  assert.equal(gate.held(), 'prompt');
  // The user allows the MagicDNS scope: the socket goes there.
  gate.settle(TAILNET, 'granted');
  assert.equal(gate.choose(LOOPBACK), TAILNET);
  assert.equal(gate.held(), null);
});

test('denied MagicDNS next to a reachable localhost connects via localhost', () => {
  const gate = gateWith({ [TAILNET]: 'denied', [LOOPBACK]: 'granted' });
  assert.equal(gate.choose(TAILNET), LOOPBACK);
  assert.equal(gate.held(), null);
  gate.failures.clear();
  assert.equal(gate.choose(LOOPBACK), LOOPBACK);
});

test('when every candidate is permitted but failing, the gate keeps retrying instead of holding', () => {
  const gate = gateWith({ [TAILNET]: 'granted', [LOOPBACK]: 'unsupported' });
  gate.failed(TAILNET);
  gate.failed(LOOPBACK);
  assert.equal(gate.held(), null);
  assert.equal(gate.choose(LOOPBACK), LOOPBACK);
});
