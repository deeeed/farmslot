import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertPasswordSessionIdentity,
  assertPasswordSessionIdentityMatch,
} from './verify-password-session-proof.mjs';

test('password session proof verifies exact gateway URL, principal, and device sessionId across relaunch', () => {
  const before = assertPasswordSessionIdentity(
    {
      gatewayUrl: 'ws://127.0.0.1:7890',
      principalId: 'owner',
      sessionId: 'a'.repeat(32),
      activeOnGateway: true,
    },
    7890,
    'owner',
  );
  const matched = assertPasswordSessionIdentityMatch(
    before,
    {
      gatewayUrl: 'ws://127.0.0.1:7890/ws',
      principalId: 'owner',
      sessionId: 'a'.repeat(32),
      activeOnGateway: true,
    },
    7890,
    'owner',
  );
  assert.equal(matched.sessionId, 'a'.repeat(32));

  // Fallback to a different profile URL, principal, or pre-existing device session must fail.
  assert.throws(
    () =>
      assertPasswordSessionIdentityMatch(
        before,
        {
          gatewayUrl: 'ws://127.0.0.1:7777/ws',
          principalId: 'owner',
          sessionId: 'a'.repeat(32),
          activeOnGateway: true,
        },
        7890,
      ),
    /Expected Companion gateway URL/,
  );
  assert.throws(
    () =>
      assertPasswordSessionIdentityMatch(
        before,
        {
          gatewayUrl: 'ws://127.0.0.1:7890/ws',
          principalId: 'other-user',
          sessionId: 'a'.repeat(32),
          activeOnGateway: true,
        },
        7890,
      ),
    /Principal changed across relaunch/,
  );
  assert.throws(
    () =>
      assertPasswordSessionIdentityMatch(
        before,
        {
          gatewayUrl: 'ws://127.0.0.1:7890/ws',
          principalId: 'owner',
          sessionId: 'b'.repeat(32),
          activeOnGateway: true,
        },
        7890,
      ),
    /Device sessionId changed across relaunch/,
  );
});
