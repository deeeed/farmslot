import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods, type NativeProfileInfo } from '@farmslot/protocol';

import {
  assertSessionModelAllowed,
  withContinuedSessionPrivacy,
  withSwitchProfilePrivacyTier,
} from './native-session-profile-switch.js';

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

test('a chat continued on another account passes the privacy check of a profile switch', async () => {
  const profile = (id: string, scope: NativeProfileInfo['scope']): NativeProfileInfo => ({
    id,
    runner: 'codex',
    scope,
    directory: `/profiles/${id}`,
    accountContextId: `ctx-${id}`,
    state: 'active',
  });
  const profiles = [profile('home', 'personal'), profile('job', 'work')];
  const launch = { sessionId: 'new', cwd: '/work/repo', runner: 'codex' };
  const check = (extra: Record<string, unknown>, tier?: 'employer' | 'personal') =>
    withContinuedSessionPrivacy(
      { ...launch, ...extra },
      'local',
      async () => ({ profiles }),
      async () => tier,
    );
  const on = (id: string) => ({
    continuesSessionId: 'old',
    profileId: id,
    accountContextId: `ctx-${id}`,
  });

  await assert.rejects(check(on('home'), 'employer'), /"personal" is not permitted.*"employer"/);
  // The node's own account counts as personal, as it does for a profile switch.
  await assert.rejects(check({ continuesSessionId: 'old' }, 'employer'), /not permitted/);
  await assert.rejects(check(on('job'), 'personal'), /not permitted/);
  await assert.rejects(
    check({ ...on('job'), accountContextId: 'ctx-stale' }, 'employer'),
    /profile changed/,
  );
  // An allowed launch goes on without the marker, and an ordinary one is not checked.
  const allowed = await check(on('job'), 'employer');
  assert.deepEqual(allowed, { ...launch, profileId: 'job', accountContextId: 'ctx-job' });
  assert.deepEqual(await check({}, 'employer'), launch);
});

test('a model change is refused for an effort its runner does not take', async () => {
  await assert.rejects(
    assertSessionModelAllowed({ effort: 'nonsense' }, { runner: 'claude', model: 'opus' }, 'local'),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
  );
  await assertSessionModelAllowed({ effort: null }, { runner: 'claude', effort: 'high' }, 'local');
});
