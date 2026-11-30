import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { Command } from 'commander';

import { registerAuthCommands } from './commands/auth.js';
import { promptHidden } from './commands/password-prompt.js';
import {
  describeProbe,
  exchangePerson,
  probeGatewayAuth,
  type StagedPersonExchange,
  verifyAndSavePersonExchange,
} from './gateway-auth.js';
import { effectiveCredential } from './gateway-client.js';
import type { GatewayProfile, GatewayProfilesFile } from './gateway-profiles.js';

test('effectiveCredential never discovers a credential for an uncredentialed target', () => {
  assert.equal(effectiveCredential(undefined), null);
  assert.deepEqual(effectiveCredential({ token: 'profile-secret' }), { token: 'profile-secret' });
  assert.equal(effectiveCredential(null), null);
});

test('probeGatewayAuth classifies a refused connection as unreachable', async () => {
  // Port 1 on loopback refuses immediately — typed transport error, not inactive.
  const started = Date.now();
  const probe = await probeGatewayAuth('ws://127.0.0.1:1', undefined, 2_000);
  assert.equal(probe.state, 'unreachable');
  assert.ok(probe.detail);
  // A probe reports it at once rather than waiting out a reload.
  assert.ok(Date.now() - started < 1_000);
});

test('a person-session probe of a stopped gateway reports it at once', async () => {
  const started = Date.now();
  const probe = await probeGatewayAuth(
    'ws://127.0.0.1:1',
    {
      personSession: {
        refreshToken: 'fsr_' + 'a'.repeat(32) + '_' + 'r'.repeat(43),
        session: {
          id: 'a'.repeat(32),
          principalId: 'person',
          principalGeneration: 0,
          deviceName: 'Fixture',
          deviceKind: 'cli',
          createdAt: '2026-10-16T00:00:00.000Z',
          lastRefreshedAt: '2026-10-16T00:00:00.000Z',
          refreshExpiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      },
    },
    2_000,
  );
  assert.notEqual(probe.state, 'authenticated');
  // Its token refresh fails at once as well, rather than waiting out a reload.
  assert.ok(Date.now() - started < 1_000);
});

test('auth status description reports transport and authority as separate axes', () => {
  const description = describeProbe(
    'farm',
    { url: 'ws://127.0.0.1:7777', authMode: 'token', secret: 'hidden' },
    {
      state: 'authenticated',
      authMode: 'token',
      principal: {
        id: 'sam',
        displayName: 'sam',
        subjectKind: 'person',
        roles: [{ role: 'operator', scope: { kind: 'global' } }],
      },
    },
  );
  assert.match(description, /authenticated \(token\)/u);
  assert.match(description, /as sam \[operator:global\]/u);
  assert.doesNotMatch(description, /hidden/u);
});

test('login never accepts a password in argv and refuses password exchange over plain remote ws://', async () => {
  const program = new Command();
  registerAuthCommands(program);
  const login = program.commands.find((cmd) => cmd.name() === 'login');
  assert.ok(login);
  const passwordOption = login.options.find((opt) => opt.long === '--password');
  assert.ok(passwordOption);
  assert.equal(
    passwordOption.required,
    false,
    '--password must be a boolean prompt flag, not argv',
  );
  assert.equal(passwordOption.optional, false);
  assert.ok(login.options.some((opt) => opt.long === '--password-stdin'));
  assert.ok(login.options.some((opt) => opt.long === '--principal'));

  const profile: GatewayProfile = { url: 'ws://192.168.128.61:7777' };
  await assert.rejects(
    exchangePerson(profile, { password: 'correct horse battery' }),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(profile.secret, undefined);
  assert.equal(profile.personSession, undefined);
});

test('verifyAndSavePersonExchange preserves the previous login and revokes the new session when verification fails', async () => {
  const existingSecret = 'fs_existing_service_secret';
  const profile: GatewayProfile = {
    url: 'ws://127.0.0.1:7777',
    authMode: 'token',
    secret: existingSecret,
  };
  const profiles: GatewayProfilesFile = { gateways: { local: profile } };
  let discarded = 0;
  let saved = 0;
  const staged: StagedPersonExchange = {
    accessToken: `fsa_${'a'.repeat(32)}_${'b'.repeat(43)}`,
    personSession: {
      refreshToken: `fsr_${'a'.repeat(32)}_${'c'.repeat(43)}`,
      session: {
        id: 'a'.repeat(32),
        principalId: 'owner',
        principalGeneration: 0,
        deviceName: 'CLI on host',
        deviceKind: 'cli',
        createdAt: '2026-10-16T00:00:00.000Z',
        lastRefreshedAt: '2026-10-16T00:00:00.000Z',
        refreshExpiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    },
    discard: async () => {
      discarded += 1;
    },
  };

  // Failed probe: old profile secret stays intact, saveProfiles is never called, session is revoked.
  const failed = await verifyAndSavePersonExchange(profile, profiles, staged, {
    probe: async () => ({ state: 'unreachable', detail: 'connection reset' }),
    save: () => {
      saved += 1;
    },
  });
  assert.equal(failed.state, 'unreachable');
  assert.equal(profile.secret, existingSecret);
  assert.equal(profile.personSession, undefined);
  assert.equal(saved, 0);
  assert.equal(discarded, 1);

  // Thrown probe: old profile secret stays intact and unverified session is revoked.
  await assert.rejects(
    verifyAndSavePersonExchange(profile, profiles, staged, {
      probe: async () => {
        throw new Error('probe timed out');
      },
      save: () => {
        saved += 1;
      },
    }),
    /probe timed out/,
  );
  assert.equal(profile.secret, existingSecret);
  assert.equal(profile.personSession, undefined);
  assert.equal(saved, 0);
  assert.equal(discarded, 2);

  // Failed saveProfiles (e.g. concurrent gateways.json edit): restore profile and revoke the unsaved session.
  await assert.rejects(
    verifyAndSavePersonExchange(profile, profiles, staged, {
      probe: async () => ({
        state: 'authenticated',
        authMode: 'token',
        principal: { id: 'owner', displayName: 'owner', subjectKind: 'person', roles: [] },
      }),
      save: () => {
        throw new Error('gateways.json changed on disk');
      },
    }),
    /gateways\.json changed on disk/,
  );
  assert.equal(profile.secret, existingSecret);
  assert.equal(profile.personSession, undefined);
  assert.equal(saved, 0);
  assert.equal(discarded, 3);

  // Successful verification commits personSession, removes the old secret, and saves profiles.
  const ok = await verifyAndSavePersonExchange(profile, profiles, staged, {
    probe: async () => ({
      state: 'authenticated',
      authMode: 'token',
      principal: { id: 'owner', displayName: 'owner', subjectKind: 'person', roles: [] },
    }),
    save: () => {
      saved += 1;
    },
  });
  assert.equal(ok.state, 'authenticated');
  assert.equal(profile.secret, undefined);
  assert.deepEqual(profile.personSession, staged.personSession);
  assert.equal(saved, 1);
  assert.equal(discarded, 3);
});

test('promptHidden deletes a whole Unicode code point on Backspace without leaving lone surrogates', async () => {
  const input = new PassThrough() as PassThrough & { setRawMode?: (mode: boolean) => void };
  const rawModes: boolean[] = [];
  input.setRawMode = (mode: boolean) => {
    rawModes.push(mode);
  };
  let written = '';
  const output = {
    write(chunk: string | Uint8Array): boolean {
      written += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    },
  };

  const pending = promptHidden('Password: ', { input, output });
  input.write('pass🔑\u007f😀\bword\r');
  const result = await pending;

  assert.equal(result, 'password');
  assert.equal(/[\uD800-\uDFFF]/.test(result), false);
  assert.deepEqual(rawModes, [true, false]);
  assert.equal(written, 'Password: \n');
});
