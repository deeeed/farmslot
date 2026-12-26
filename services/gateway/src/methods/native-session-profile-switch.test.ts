import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods, type NativeProfileInfo } from '@farmslot/protocol';

import {
  governingFolder,
  withCheckedSessionModel,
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
  let sourceCwd = '/work/repo';
  const check = (extra: Record<string, unknown>, tier?: 'employer' | 'personal') =>
    withContinuedSessionPrivacy(
      { ...launch, ...extra },
      'local',
      {
        listProfiles: async () => ({ profiles }),
        readSource: async () => ({ cwd: sourceCwd }),
      },
      async (cwd) => (cwd === '/work/repo' ? tier : undefined),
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

  // Either workspace refuses: where the conversation is from, and where it goes on.
  await assert.rejects(
    check({ continuesSessionId: 'old', cwd: '/elsewhere' }, 'employer'),
    /not permitted/,
  );
  sourceCwd = '/elsewhere';
  await assert.rejects(check({ continuesSessionId: 'old' }, 'employer'), /not permitted/);
});

test('a chat in a new worktree keeps the privacy tier of the folder it came from', async () => {
  const cwd = '/state/chat-worktrees/repo-1';
  const cwdGit = { source: '/work/repo' };
  assert.equal(governingFolder({ cwd: '/work/repo' }), '/work/repo');
  assert.equal(governingFolder({ cwd, cwdGit }), '/work/repo');
  // An unread source would otherwise pass as a folder of no project.
  assert.throws(() => governingFolder({ cwd }), /worktree was made from is unknown/);
  await assert.rejects(
    withContinuedSessionPrivacy(
      { sessionId: 'new', cwd, runner: 'codex', continuesSessionId: 'old' },
      'local',
      { listProfiles: async () => ({ profiles: [] }), readSource: async () => ({ cwd, cwdGit }) },
      async (folder) => (folder === '/work/repo' ? 'employer' : undefined),
    ),
    /not permitted/,
  );
});

test('a model change is checked as the pair it makes, and names the setting it was checked against', async () => {
  await assert.rejects(
    withCheckedSessionModel({ effort: 'nonsense' }, { runner: 'claude', model: 'opus' }, 'local'),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
  );
  assert.deepEqual(
    await withCheckedSessionModel(
      { sessionId: 's', effort: null },
      { runner: 'claude', model: 'opus', effort: 'high' },
      'local',
    ),
    { sessionId: 's', effort: null, expected: { model: 'opus', effort: 'high' } },
  );
});
