import assert from 'node:assert/strict';
import test from 'node:test';

import {
  exchangeSignInAttempts,
  passwordProtectedHost,
  passwordProtectedUrl,
} from '../src/index.js';

test('a password may travel over TLS, to this machine, or to a Tailscale peer only', () => {
  for (const url of [
    'wss://192.168.128.61:7778/ws',
    'ws://localhost:7777/ws',
    'ws://127.0.0.1:7777',
    'ws://[::1]:7777',
    'ws://100.113.11.11:7777',
    'ws://macwork.tail73dab7.ts.net:7777/ws',
    'ws://[fd7a:115c:a1e0::1]:7777',
  ])
    assert.equal(passwordProtectedUrl(url), true, url);
  for (const url of [
    'ws://192.168.128.61:7777/ws',
    'ws://10.0.0.2:7777',
    'ws://100.128.0.1',
    'nonsense',
  ])
    assert.equal(passwordProtectedUrl(url), false, url);
  assert.equal(passwordProtectedHost('::ffff:127.0.0.1'), true);
});

test('a password attempt is refused before it is sent over an unprotected URL', async () => {
  const sent: unknown[] = [];
  await assert.rejects(
    exchangeSignInAttempts(
      [{ code: 'A'.repeat(32) }, { password: 'A'.repeat(32) }],
      async (secret) => {
        sent.push(secret);
        throw Object.assign(new Error('Pairing code is invalid'), { code: 'PAIRING_FAILED' });
      },
      'ws://192.168.128.61:7777/ws',
    ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.deepEqual(sent, [{ code: 'A'.repeat(32) }]);
});
