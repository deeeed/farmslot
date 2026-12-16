import assert from 'node:assert/strict';
import test from 'node:test';

import { gatewayStatusMessage, gatewayWaitingMessage } from './gateway-status-message.js';
import type { LocalNetworkAccessState } from './local-network-access.js';
import {
  CandidateGate,
  hostAddressSpace,
  localNetworkTarget,
} from './local-network-access-check.js';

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
  const gate = new CandidateGate(
    () => undefined,
    () => urls,
    HOSTED_PAGE,
  );
  // Settled up front: no lazy permission check runs.
  for (const [url, state] of Object.entries(states)) gate.settle(url, state);
  return gate;
}

test('a failed loopback keeps retrying while the permission action surfaces for MagicDNS', () => {
  const gate = gateWith({ [TAILNET]: 'prompt', [LOOPBACK]: 'granted' });
  assert.equal(gate.choose(TAILNET), LOOPBACK);
  assert.equal(gate.held(), null);
  // The loopback socket fails: a second tailnet device, or this machine's gateway restarting.
  gate.failed(LOOPBACK);
  assert.equal(gate.choose(LOOPBACK), LOOPBACK, 'retry stays on the permitted candidate');
  assert.notEqual(gate.choose(TAILNET), null, 'recovery stays enabled');
  assert.equal(gate.held(), 'prompt', 'the UI offers the MagicDNS permission');
  // The user allows the MagicDNS scope: an unfailed permitted candidate wins.
  gate.settle(TAILNET, 'granted');
  assert.equal(gate.choose(LOOPBACK), TAILNET);
  assert.equal(gate.held(), null);
});

test('denied MagicDNS next to a reachable localhost connects via localhost', () => {
  const gate = gateWith({ [TAILNET]: 'denied', [LOOPBACK]: 'granted' });
  assert.equal(gate.choose(TAILNET), LOOPBACK);
  assert.equal(gate.held(), null);
});

test('with no permitted candidate the gate holds the socket and recovery stops', () => {
  const gate = gateWith({ [TAILNET]: 'prompt', [LOOPBACK]: 'denied' });
  assert.equal(gate.choose(TAILNET), null);
  assert.equal(gate.held(), 'prompt');
});

test('when every candidate is permitted but failing, the gate keeps retrying without an action', () => {
  const gate = gateWith({ [TAILNET]: 'granted', [LOOPBACK]: 'unsupported' });
  gate.failed(TAILNET);
  gate.failed(LOOPBACK);
  assert.equal(gate.held(), null);
  assert.equal(gate.choose(LOOPBACK), LOOPBACK);
});

test('Doctor keeps the gateway-down copy while a permitted candidate retries next to the prompt', () => {
  const retrying = gateWith({ [TAILNET]: 'prompt', [LOOPBACK]: 'granted' });
  retrying.failed(LOOPBACK); // this machine's gateway is stopped
  assert.equal(retrying.held(), 'prompt');
  // After the loopback socket fails, gatewayUrl has already rotated to MagicDNS; the copy
  // must name the endpoint actually being retried.
  const client = { gatewayUrl: TAILNET, insecureContentBlocked: false, localNetwork: retrying };
  assert.equal(gatewayStatusMessage(client), gatewayWaitingMessage(LOOPBACK));
  // Nothing permitted to retry: the permission prompt alone carries the action.
  const held = gateWith({ [TAILNET]: 'prompt', [LOOPBACK]: 'denied' });
  assert.equal(gatewayStatusMessage({ ...client, localNetwork: held }), '');
});
