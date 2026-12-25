import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods } from '@farmslot/protocol';

import { withSwitchProfilePrivacyTier } from './native-session-profile-switch.js';

test('withSwitchProfilePrivacyTier ignores non-switch methods and validates privacyTier values', async () => {
  const untouched = { sessionId: 's1', privacyTier: 'bogus' };
  assert.deepEqual(
    await withSwitchProfilePrivacyTier(Methods.NATIVE_SESSION_RENAME, untouched, '/tmp', 'local'),
    untouched,
  );
  await assert.rejects(
    withSwitchProfilePrivacyTier(Methods.NATIVE_SESSION_SWITCH_PROFILE, untouched, '/tmp', 'local'),
    /Unknown privacy tier/,
  );
});
