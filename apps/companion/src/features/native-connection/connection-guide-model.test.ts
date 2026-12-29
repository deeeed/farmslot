import assert from 'node:assert/strict';
import test from 'node:test';

import {
  connectionSummary,
  connectionTestFailure,
  gatewayUrlProblem,
  isLoopbackGatewayUrl,
  pairedGatewayStep,
} from './connection-guide-model';

test('the pill names the state in words', () => {
  const base = { status: 'disconnected', access: 'none', busy: false, profileName: null } as const;
  const label = (input: Partial<Parameters<typeof connectionSummary>[0]>) =>
    connectionSummary({ ...base, ...input }).label;
  assert.equal(label({}), 'Not connected yet');
  assert.equal(label({ status: 'connecting' }), 'Not connected yet');
  assert.equal(label({ busy: true }), 'Connecting…');
  assert.equal(label({ status: 'connecting', profileName: 'Studio' }), 'Connecting…');
  assert.equal(label({ profileName: 'Studio' }), 'Not connected to Studio');
  assert.equal(
    label({ status: 'connected', access: 'farm', profileName: 'Studio' }),
    'Connected to Studio',
  );
  assert.match(label({ status: 'connected', profileName: 'Studio' }), /no workspace access/);
});

test('a typed address says what to fix', () => {
  assert.match(gatewayUrlProblem(' ') ?? '', /Enter the address/);
  assert.match(gatewayUrlProblem('http://mac:7777') ?? '', /Use ws:\/\//);
  assert.match(gatewayUrlProblem('https://mac') ?? '', /Use wss:\/\//);
  assert.match(gatewayUrlProblem('192.168.1.20:7777') ?? '', /Start the address/);
  assert.match(gatewayUrlProblem('ws://') ?? '', /not complete|Add the host/);
  assert.equal(gatewayUrlProblem('ws://192.168.1.20:7777/ws'), null);
  assert.equal(gatewayUrlProblem('wss://mac.example.ts.net:7778/ws'), null);
});

test('a failed test separates a gateway that wants a sign-in from no answer', () => {
  const url = 'ws://192.168.1.20:7777/ws';
  const auth = Object.assign(new Error('token_missing'), { code: 'AUTH_FAILED' });
  assert.equal(connectionTestFailure(url, auth).tone, 'ok');
  const limited = Object.assign(new Error('Retry after 30s.'), { code: 'AUTH_RATE_LIMITED' });
  assert.deepEqual(connectionTestFailure(url, limited), {
    tone: 'fail',
    message: 'The gateway refused the test: Retry after 30s.',
  });
  const other = Object.assign(new Error('busy'), { code: 'RATE_LIMITED' });
  assert.match(connectionTestFailure(url, other).message, /refused the test: busy/);
  assert.match(connectionTestFailure(url, new Error('socket')).message, /same Wi-Fi/);
  assert.match(
    connectionTestFailure('ws://localhost:7777/ws', new Error('socket')).message,
    /phone itself/,
  );
  assert.equal(isLoopbackGatewayUrl('ws://127.0.0.1:7777'), true);
  assert.equal(isLoopbackGatewayUrl('ws://10.0.0.4:7777'), false);
});

test('only the gateway that was paired opens its workspace', () => {
  const paired = { activeProfileId: 'a', status: 'connected', access: 'farm' } as const;
  assert.equal(pairedGatewayStep('a', paired), 'open');
  assert.equal(pairedGatewayStep('a', { ...paired, access: 'none' }), 'wait');
  assert.equal(pairedGatewayStep('a', { ...paired, status: 'connecting' }), 'wait');
  assert.equal(pairedGatewayStep('a', { ...paired, activeProfileId: 'b' }), 'drop');
});
