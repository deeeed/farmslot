import assert from 'node:assert/strict';
import test from 'node:test';

import { Command } from 'commander';

import { registerAuthCommands } from './commands/auth.js';
import { describeProbe, exchangePerson, probeGatewayAuth } from './gateway-auth.js';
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
  const profiles: GatewayProfilesFile = { gateways: { remote: profile } };
  await assert.rejects(
    exchangePerson(profile, profiles, { password: 'correct horse battery' }),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(profile.secret, undefined);
  assert.equal(profile.personSession, undefined);
});
