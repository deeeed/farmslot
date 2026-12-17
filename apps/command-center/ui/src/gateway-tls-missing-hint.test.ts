import assert from 'node:assert/strict';
import test from 'node:test';

import { gatewayTlsMissingHint } from './gateway-status-message.js';
import { filterConnectableGatewayUrls } from './gateway-url.js';

test('a hosted page with only a ws:// LAN candidate names TLS and both ways out', () => {
  const candidate = 'ws://192.168.1.20:17890/ws';
  const hosted = { protocol: 'https:', host: 'farmslot.io' };
  // The candidate is not silently dropped: it is the blocked one the hint names.
  assert.deepEqual(filterConnectableGatewayUrls([candidate], hosted), {
    connectable: [],
    blocked: [candidate],
  });
  const hint = gatewayTlsMissingHint(candidate);
  assert.equal(hint.gatewayUiUrl, 'http://192.168.1.20:17890/');
  assert.match(hint.text, /^TLS missing: open gateway UI or run `farmslot certs setup`\./u);
  assert.ok(hint.text.includes(candidate));
  assert.ok(hint.text.includes('http://192.168.1.20:17890/'));
});
