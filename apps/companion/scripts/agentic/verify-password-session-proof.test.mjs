import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertPasswordSessionBaselineReady,
  assertPasswordSessionCreated,
  assertPasswordSessionIdentity,
  assertPasswordSessionIdentityMatch,
  buildPasswordCheckProbeSource,
  containsDecodedSecret,
  createPasswordFingerprint,
  fillCredentialsFromFixture,
  inspectCompanionStorageForPassword,
  openCompanionRoute,
  readPasswordFixture,
  readRequiredBaselineState,
  relaunchCompanionApp,
  resolveCompanionPlatform,
  resolveFixturePathFromInvocation,
  resolveProofStatePath,
  waitForPasswordSessionSnapshot,
} from './verify-password-session-proof.mjs';

const cleanStorageFlags = {
  passwordPersisted: false,
  storageRedactionVerified: true,
};

test('password session proof verifies a newly created device session, exact identity across relaunch, and zero raw password persistence', () => {
  const priorSessionId = '9'.repeat(32);
  const newSessionId = 'a'.repeat(32);

  // Reusing a pre-existing session from an earlier run must fail.
  assert.throws(
    () =>
      assertPasswordSessionCreated(
        {
          gatewayUrl: 'ws://127.0.0.1:7890',
          principalId: 'owner',
          sessionId: priorSessionId,
          activeOnGateway: true,
          ...cleanStorageFlags,
        },
        7890,
        'owner',
        priorSessionId,
      ),
    /did not create a new device session/,
  );

  // Persisting the raw fixture password or skipping the storage redaction check must fail.
  assert.throws(
    () =>
      assertPasswordSessionIdentity(
        {
          gatewayUrl: 'ws://127.0.0.1:7890',
          principalId: 'owner',
          sessionId: newSessionId,
          activeOnGateway: true,
          passwordPersisted: true,
          storageRedactionVerified: false,
        },
        7890,
        'owner',
      ),
    /Raw fixture password was persisted/,
  );
  assert.throws(
    () =>
      assertPasswordSessionIdentity(
        {
          gatewayUrl: 'ws://127.0.0.1:7890',
          principalId: 'owner',
          sessionId: newSessionId,
          activeOnGateway: true,
          passwordPersisted: false,
          storageRedactionVerified: false,
        },
        7890,
        'owner',
      ),
    /storage redaction check did not confirm/,
  );

  const before = assertPasswordSessionCreated(
    {
      gatewayUrl: 'ws://127.0.0.1:7890',
      principalId: 'owner',
      sessionId: newSessionId,
      activeOnGateway: true,
      ...cleanStorageFlags,
    },
    7890,
    'owner',
    priorSessionId,
  );
  assert.equal(before.priorSessionId, priorSessionId);
  assert.equal(before.passwordPersisted, false);
  assert.equal(before.storageRedactionVerified, true);

  const matched = assertPasswordSessionIdentityMatch(
    before,
    {
      gatewayUrl: 'ws://127.0.0.1:7890/ws',
      principalId: 'owner',
      sessionId: newSessionId,
      activeOnGateway: true,
      ...cleanStorageFlags,
    },
    7890,
    'owner',
  );
  assert.equal(matched.sessionId, newSessionId);

  // Fallback to a different profile URL, principal, or device session must fail.
  assert.throws(
    () =>
      assertPasswordSessionIdentityMatch(
        before,
        {
          gatewayUrl: 'ws://127.0.0.1:7777/ws',
          principalId: 'owner',
          sessionId: newSessionId,
          activeOnGateway: true,
          ...cleanStorageFlags,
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
          sessionId: newSessionId,
          activeOnGateway: true,
          ...cleanStorageFlags,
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
          ...cleanStorageFlags,
        },
        7890,
      ),
    /Device sessionId changed across relaunch/,
  );
});

test('password fixture reader supports plain text and JSON fixtures while rejecting empty secrets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'password-fixture-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const textFixture = join(dir, 'plain.txt');
  writeFileSync(textFixture, 'correct horse battery \n', 'utf8');
  assert.deepEqual(readPasswordFixture(textFixture), { password: 'correct horse battery ' });

  const jsonFixture = join(dir, 'fixture.json');
  writeFileSync(
    jsonFixture,
    JSON.stringify({ password: 'json password', principalId: 'alice' }),
    'utf8',
  );
  assert.deepEqual(readPasswordFixture(jsonFixture), {
    password: 'json password',
    principalId: 'alice',
  });

  const emptyFixture = join(dir, 'empty.txt');
  writeFileSync(emptyFixture, '\n', 'utf8');
  assert.throws(() => readPasswordFixture(emptyFixture), /empty password/);

  // Token and pairing-code shapes must be rejected in password proof fixtures so the unified
  // sign-in field cannot bypass password verification.
  const tokenFixture = join(dir, 'token.txt');
  writeFileSync(tokenFixture, `fs_${'a'.repeat(32)}_secret\n`, 'utf8');
  assert.throws(() => readPasswordFixture(tokenFixture), /token credential/i);

  const pairingFixture = join(dir, 'pairing.json');
  writeFileSync(pairingFixture, JSON.stringify({ password: 'Ab-_'.repeat(8) }), 'utf8');
  assert.throws(() => readPasswordFixture(pairingFixture), /pairing-code-shaped/i);

  // Fixture paths with spaces and quotes are read verbatim from recipe-invocation.json without shell splitting.
  const spacedDir = join(dir, "dir with spaces and 'quotes'");
  mkdirSync(spacedDir, { recursive: true });
  const spacedFixture = join(spacedDir, 'owner fixture.json');
  writeFileSync(spacedFixture, JSON.stringify({ password: 'space path password' }), 'utf8');
  const artifactsDir = join(dir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(
    join(artifactsDir, 'recipe-invocation.json'),
    JSON.stringify({ version: 1, params: { gateway_port: 7890, fixture_path: spacedFixture } }),
    'utf8',
  );
  const resolvedPath = resolveFixturePathFromInvocation(artifactsDir);
  assert.equal(resolvedPath, spacedFixture);
  assert.deepEqual(readPasswordFixture(resolvedPath), { password: 'space path password' });

  // Attempt-private proof state path resolves inside RECIPE_ARTIFACTS_DIR and capture refuses a missing baseline.
  const attemptState = resolveProofStatePath(undefined, artifactsDir);
  assert.equal(attemptState, join(artifactsDir, 'password-session-proof.json'));
  assert.throws(
    () => readRequiredBaselineState(attemptState),
    /Missing baseline proof state.*Run the baseline step/,
  );
  writeFileSync(
    attemptState,
    JSON.stringify({ initialized: true, priorSessionId: '9'.repeat(32), priorSessionIds: [] }),
    'utf8',
  );
  assert.deepEqual(readRequiredBaselineState(attemptState), {
    initialized: true,
    priorSessionId: '9'.repeat(32),
    priorSessionIds: ['9'.repeat(32)],
    priorGatewayUrl: null,
  });
});

test('relaunch verification polls until the app reconnects and fails cleanly on timeout', async () => {
  let attempts = 0;
  let clock = 0;
  const result = await waitForPasswordSessionSnapshot(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error('Companion is not connected with an active person device session');
      }
      return {
        gatewayUrl: 'ws://127.0.0.1:7890/ws',
        principalId: 'owner',
        sessionId: 'c'.repeat(32),
        activeOnGateway: true,
        ...cleanStorageFlags,
      };
    },
    (snapshot) => assertPasswordSessionIdentity(snapshot, 7890, 'owner'),
    {
      timeoutMs: 2_000,
      intervalMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.equal(attempts, 3);
  assert.equal(result.sessionId, 'c'.repeat(32));

  clock = 0;
  await assert.rejects(
    () =>
      waitForPasswordSessionSnapshot(
        async () => {
          throw new Error('Bridge not ready');
        },
        (snapshot) => assertPasswordSessionIdentity(snapshot, 7890, 'owner'),
        {
          timeoutMs: 500,
          intervalMs: 250,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      ),
    /Timed out after 500ms waiting for password session: Bridge not ready/,
  );
});

test('password-sign-in recipe uses only non-secret fixture reference params and verifies no raw password persistence', () => {
  const recipe = JSON.parse(
    readFileSync(new URL('./recipe/recipes/password-sign-in.recipe.json', import.meta.url), 'utf8'),
  );
  const sensitiveKey =
    /(?:api[-_]?key|auth|credential|mnemonic|pass(?:word)?|private[-_]?key|secret|seed|srp|token|vault)/iu;
  const paramKeys = Object.keys(recipe.paramsSchema?.properties ?? {});
  assert.ok(paramKeys.includes('gateway_port'));
  assert.ok(paramKeys.includes('fixture_path'));
  for (const key of paramKeys) {
    assert.equal(
      sensitiveKey.test(key),
      false,
      `Recipe parameter '${key}' would be redacted in recipe-invocation.json`,
    );
  }
  assert.equal(recipe.workflow.nodes['profile-password'].action, 'command');
  assert.ok(recipe.workflow.nodes['record-prior-session']);
  assert.ok(recipe.workflow.nodes['relaunch-app-ready']);
  // Never interpolate fixture_path into shell commands (paths with spaces/quotes must stay literal JSON data).
  for (const [nodeId, node] of Object.entries(recipe.workflow.nodes)) {
    if (node.action === 'command') {
      assert.equal(
        String(node.cmd).includes('{{params.fixture_path}}'),
        false,
        `Node '${nodeId}' must not shell-interpolate fixture_path`,
      );
    }
  }
  assert.match(recipe.workflow.nodes['profile-password'].cmd, /--fixture-from-invocation/);
  assert.match(recipe.workflow.nodes['capture-session-identity'].cmd, /--fixture-from-invocation/);
  assert.match(
    recipe.workflow.nodes['reconnected-after-relaunch'].cmd,
    /--fixture-from-invocation/,
  );
  assert.match(recipe.workflow.nodes['record-prior-session'].cmd, /--state-in-artifacts/);
  assert.match(recipe.workflow.nodes['capture-session-identity'].cmd, /--state-in-artifacts/);
  assert.match(recipe.workflow.nodes['reconnected-after-relaunch'].cmd, /--state-in-artifacts/);
  assert.match(
    recipe.workflow.nodes['connect-relaunch'].cmd,
    /verify-password-session-proof\.mjs relaunch/,
  );
  assert.match(
    recipe.workflow.nodes['connect-app-ready'].cmd,
    /verify-password-session-proof\.mjs wait-ready/,
  );
  assert.match(
    recipe.workflow.nodes['open-connection'].cmd,
    /verify-password-session-proof\.mjs open-connection/,
  );
  assert.match(
    recipe.workflow.nodes['relaunch-after-password'].cmd,
    /verify-password-session-proof\.mjs relaunch/,
  );
  assert.match(
    recipe.workflow.nodes['relaunch-app-ready'].cmd,
    /verify-password-session-proof\.mjs wait-ready/,
  );
  assert.equal(
    JSON.stringify(recipe).includes('companion-tab-settings'),
    false,
    'Password sign-in recipe must not depend on companion-tab-settings (unavailable for native-only accounts)',
  );
  for (const [nodeId, node] of Object.entries(recipe.workflow.nodes)) {
    if (node.action === 'command') {
      assert.equal(
        String(node.cmd).includes('backlog-review-proof.mjs'),
        false,
        `Node '${nodeId}' must use platform-aware relaunch/open-connection instead of iOS-only backlog-review-proof.mjs`,
      );
      assert.equal(
        String(node.cmd).includes('temp/password-sign-in-proof.json'),
        false,
        `Node '${nodeId}' must not share proof state under temp/`,
      );
    }
  }

  const probeSource = readFileSync(
    new URL('./probes/password-session-identity.js', import.meta.url),
    'utf8',
  );
  assert.match(probeSource, /@farmslot:gatewayProfiles/);
  assert.match(probeSource, /expo-secure-store/);
  assert.match(probeSource, /passwordPersisted/);
  assert.match(probeSource, /storageRedactionVerified/);
  assert.match(probeSource, /containsDecodedSecret/);
  assert.match(probeSource, /isStrictPersonSessionRecord/);
  assert.match(probeSource, /__EXPECTED_PASSWORD_CHECK__/);
  assert.match(probeSource, /sha256Hex/);
  assert.doesNotMatch(probeSource, /__EXPECTED_PASSWORD__\b/);

  const priorProbeSource = readFileSync(
    new URL('./probes/password-session-prior.js', import.meta.url),
    'utf8',
  );
  assert.match(priorProbeSource, /connection\.initializing/);
  assert.match(priorProbeSource, /!connection\.client/);
  assert.match(priorProbeSource, /expo-secure-store/);
  assert.match(priorProbeSource, /@farmslot:gatewayProfiles/);
  assert.match(priorProbeSource, /priorSessionIds/);
  assert.match(priorProbeSource, /initialized:\s*true/);
});

test('baseline recording waits for restored sessions and preserves persisted SecureStore session IDs', async () => {
  let attempts = 0;
  let clock = 0;
  const restoredId = '8'.repeat(32);
  const persistedInactiveId = '7'.repeat(32);
  const baseline = await waitForPasswordSessionSnapshot(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error(
          'Companion connection store has not finished restoring saved sessions yet.',
        );
      }
      if (attempts === 2) {
        return { initialized: false, priorSessionId: null, priorGatewayUrl: null };
      }
      return {
        initialized: true,
        priorSessionId: restoredId,
        priorSessionIds: [restoredId, persistedInactiveId],
        priorGatewayUrl: 'ws://127.0.0.1:7890/ws',
      };
    },
    assertPasswordSessionBaselineReady,
    {
      timeoutMs: 2_000,
      intervalMs: 100,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.equal(attempts, 3);
  assert.deepEqual(baseline, {
    initialized: true,
    priorSessionId: restoredId,
    priorSessionIds: [restoredId, persistedInactiveId],
    priorGatewayUrl: 'ws://127.0.0.1:7890/ws',
  });
  // Reusing either the active restored session or any persisted SecureStore baseline session must fail.
  for (const reusedId of [restoredId, persistedInactiveId]) {
    assert.throws(
      () =>
        assertPasswordSessionCreated(
          {
            gatewayUrl: 'ws://127.0.0.1:7890/ws',
            principalId: 'owner',
            sessionId: reusedId,
            activeOnGateway: true,
            ...cleanStorageFlags,
          },
          7890,
          'owner',
          baseline.priorSessionIds,
        ),
      /did not create a new device session/,
    );
  }
});

test('decoded storage inspection catches JSON-escaped quotes/backslashes and unexpected SecureStore keys', () => {
  const trickyPassword = 'my "quoted" \\ password';
  const activeProfile = {
    id: 'p1',
    name: 'Local',
    url: 'ws://127.0.0.1:7890/ws',
    authMode: 'token',
  };
  const cleanProfilesJson = JSON.stringify([activeProfile]);
  const cleanSecretJson = JSON.stringify({
    format: 'farmslot.profile-login.v1',
    kind: 'person',
    gatewayUrl: 'ws://127.0.0.1:7890/ws',
    auth: {
      refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
      session: { id: 'a'.repeat(32), principalId: 'owner' },
    },
  });

  // Clean person-session record passes.
  assert.deepEqual(
    inspectCompanionStorageForPassword(
      cleanProfilesJson,
      cleanSecretJson,
      activeProfile,
      trickyPassword,
    ),
    { passwordPersisted: false, storageRedactionVerified: true },
  );

  // Escaped password inside JSON string (would be missed by raw string .includes()) MUST be caught!
  const escapedInProfiles = JSON.stringify([{ ...activeProfile, leakedNote: trickyPassword }]);
  assert.equal(
    escapedInProfiles.includes(trickyPassword),
    false,
    'raw JSON escapes quotes/backslashes',
  );
  assert.equal(containsDecodedSecret(escapedInProfiles, trickyPassword), true);
  assert.deepEqual(
    inspectCompanionStorageForPassword(
      escapedInProfiles,
      cleanSecretJson,
      activeProfile,
      trickyPassword,
    ),
    { passwordPersisted: true, storageRedactionVerified: false },
  );

  // Escaped password inside SecureStore record MUST be caught.
  const escapedInSecret = JSON.stringify({
    format: 'farmslot.profile-login.v1',
    kind: 'person',
    gatewayUrl: 'ws://127.0.0.1:7890/ws',
    auth: {
      refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
      session: { id: 'a'.repeat(32), deviceName: trickyPassword },
    },
  });
  assert.equal(escapedInSecret.includes(trickyPassword), false);
  assert.deepEqual(
    inspectCompanionStorageForPassword(
      cleanProfilesJson,
      escapedInSecret,
      activeProfile,
      trickyPassword,
    ),
    { passwordPersisted: true, storageRedactionVerified: false },
  );

  // Unexpected extra key (e.g. `password` or `accessToken`) on SecureStore record fails shape check.
  const extraKeySecret = JSON.stringify({
    format: 'farmslot.profile-login.v1',
    kind: 'person',
    gatewayUrl: 'ws://127.0.0.1:7890/ws',
    password: 'other',
    auth: {
      refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
      session: { id: 'a'.repeat(32) },
    },
  });
  assert.deepEqual(
    inspectCompanionStorageForPassword(
      cleanProfilesJson,
      extraKeySecret,
      activeProfile,
      trickyPassword,
    ),
    { passwordPersisted: false, storageRedactionVerified: false },
  );

  // Salted fingerprint check catches the exact same leaked secrets without holding the raw password.
  const fingerprint = createPasswordFingerprint(trickyPassword, 'fixed-salt-for-test');
  assert.equal(JSON.stringify(fingerprint).includes(trickyPassword), false);
  assert.deepEqual(
    inspectCompanionStorageForPassword(
      cleanProfilesJson,
      cleanSecretJson,
      activeProfile,
      fingerprint,
    ),
    { passwordPersisted: false, storageRedactionVerified: true },
  );
  assert.deepEqual(
    inspectCompanionStorageForPassword(
      escapedInProfiles,
      cleanSecretJson,
      activeProfile,
      fingerprint,
    ),
    { passwordPersisted: true, storageRedactionVerified: false },
  );
});

test('inspector probe source never embeds raw fixture password and detects leaks via salted SHA-256', async () => {
  const probePath = new URL('./probes/password-session-identity.js', import.meta.url);
  const trickyPassword = 'my "quoted" \\ pässwörd🔑 ';
  const probeSource = buildPasswordCheckProbeSource(probePath, trickyPassword);

  assert.equal(probeSource.includes(trickyPassword), false);
  assert.equal(probeSource.includes(trickyPassword.trim()), false);
  assert.equal(probeSource.includes(JSON.stringify(trickyPassword)), false);
  assert.match(probeSource, /const __EXPECTED_PASSWORD_CHECK__ = /);

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runProbe = async ({ rawProfiles, rawSecretRecord }) => {
    const sessionId = 'a'.repeat(32);
    const activeProfile = {
      id: 'p1',
      name: 'Local',
      url: 'ws://127.0.0.1:7890/ws',
      authMode: 'token',
      secretStorageKey: 'farmslot.gateway-profile.p1.secret',
    };
    const fakeModules = new Map([
      [
        1,
        {
          verboseName: '/app/src/store/connection.ts',
          publicModule: {
            exports: {
              useConnectionStore: {
                getState: () => ({
                  signedOut: false,
                  status: 'connected',
                  gatewayUrl: 'ws://127.0.0.1:7890/ws',
                  principalId: 'owner',
                  personSession: { id: sessionId },
                  activeProfileId: 'p1',
                  profiles: [activeProfile],
                  client: {
                    request: async () => ({
                      sessions: [{ id: sessionId, revokedAt: null }],
                    }),
                  },
                }),
              },
            },
          },
        },
      ],
      [
        2,
        {
          verboseName: 'node_modules/@react-native-async-storage/async-storage/index.js',
          publicModule: {
            exports: {
              default: {
                getItem: async (key) => (key === '@farmslot:gatewayProfiles' ? rawProfiles : null),
              },
            },
          },
        },
      ],
      [
        3,
        {
          verboseName: 'node_modules/expo-secure-store/build/SecureStore.js',
          publicModule: {
            exports: {
              getItemAsync: async (key) =>
                key === 'farmslot.gateway-profile.p1.secret' ? rawSecretRecord : null,
            },
          },
        },
      ],
    ]);
    const execute = new AsyncFunction('__r', probeSource);
    return await execute({ getModules: () => fakeModules });
  };

  const cleanProfiles = JSON.stringify([
    { id: 'p1', name: 'Local', url: 'ws://127.0.0.1:7890/ws', authMode: 'token' },
  ]);
  const cleanSecret = JSON.stringify({
    format: 'farmslot.profile-login.v1',
    kind: 'person',
    gatewayUrl: 'ws://127.0.0.1:7890/ws',
    auth: {
      refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
      session: { id: 'a'.repeat(32), principalId: 'owner' },
    },
  });

  const cleanResult = await runProbe({ rawProfiles: cleanProfiles, rawSecretRecord: cleanSecret });
  assert.equal(cleanResult.passwordPersisted, false);
  assert.equal(cleanResult.storageRedactionVerified, true);

  // JSON-escaped password with quotes, backslash, accented chars, and emoji in AsyncStorage is caught.
  const leakedProfiles = JSON.stringify([
    {
      id: 'p1',
      name: `prefix ${trickyPassword} suffix`,
      url: 'ws://127.0.0.1:7890/ws',
      authMode: 'token',
    },
  ]);
  const leakedProfilesResult = await runProbe({
    rawProfiles: leakedProfiles,
    rawSecretRecord: cleanSecret,
  });
  assert.equal(leakedProfilesResult.passwordPersisted, true);
  assert.equal(leakedProfilesResult.storageRedactionVerified, false);

  // Trimmed password leaked inside SecureStore record is caught.
  const leakedSecret = JSON.stringify({
    format: 'farmslot.profile-login.v1',
    kind: 'person',
    gatewayUrl: 'ws://127.0.0.1:7890/ws',
    auth: {
      refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
      session: { id: 'a'.repeat(32), deviceName: trickyPassword.trim() },
    },
  });
  const leakedSecretResult = await runProbe({
    rawProfiles: cleanProfiles,
    rawSecretRecord: leakedSecret,
  });
  assert.equal(leakedSecretResult.passwordPersisted, true);
  assert.equal(leakedSecretResult.storageRedactionVerified, false);
});

test('fillCredentialsFromFixture fills password only for single-owner fixtures and reveals/fills username for multi-user fixtures', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-fill-creds-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const selection = { session: 'sim-1', platform: 'ios', target: 'mobile', udid: 'UDID-1' };

  // 1. Password-only fixture fills only the unified secret field.
  const singleFixture = join(dir, 'single.txt');
  writeFileSync(singleFixture, 'sole owner password\n', 'utf8');
  const singleEvents = [];
  const singleResult = await fillCredentialsFromFixture({
    fixturePath: singleFixture,
    selection,
    interactions: {
      press: async (args) => singleEvents.push(['press', args]),
      fill: async (args) => singleEvents.push(['fill', args]),
    },
  });
  assert.deepEqual(singleResult, {
    filled: true,
    testId: 'companion-native-profile-secret',
    usernameFilled: false,
  });
  assert.deepEqual(singleEvents, [
    [
      'fill',
      {
        ...selection,
        selector: 'id="companion-native-profile-secret"',
        text: 'sole owner password',
        verify: false,
      },
    ],
  ]);

  // 2. Fixture with principalId reveals the username field via switch-user and fills username + password.
  const multiFixture = join(dir, 'multi.json');
  writeFileSync(
    multiFixture,
    JSON.stringify({ password: 'alice secret password', principalId: 'alice' }),
    'utf8',
  );
  const multiEvents = [];
  const multiResult = await fillCredentialsFromFixture({
    fixturePath: multiFixture,
    selection,
    interactions: {
      press: async (args) => multiEvents.push(['press', args]),
      fill: async (args) => multiEvents.push(['fill', args]),
    },
  });
  assert.deepEqual(multiResult, {
    filled: true,
    testId: 'companion-native-profile-secret',
    usernameFilled: true,
  });
  assert.deepEqual(multiEvents, [
    ['press', { ...selection, selector: 'id="companion-native-profile-switch-user"' }],
    [
      'fill',
      {
        ...selection,
        selector: 'id="companion-native-profile-username"',
        text: 'alice',
        verify: false,
      },
    ],
    [
      'fill',
      {
        ...selection,
        selector: 'id="companion-native-profile-secret"',
        text: 'alice secret password',
        verify: false,
      },
    ],
  ]);

  // 3. On a PRINCIPAL_REQUIRED retry where switch-user is already hidden and username is visible,
  // fillCredentialsFromFixture still fills username and password cleanly.
  const retryEvents = [];
  const retryResult = await fillCredentialsFromFixture({
    fixturePath: multiFixture,
    selection,
    interactions: {
      press: async () => {
        throw new Error('Element not found: companion-native-profile-switch-user');
      },
      fill: async (args) => retryEvents.push(['fill', args]),
    },
  });
  assert.equal(retryResult.usernameFilled, true);
  assert.deepEqual(
    retryEvents.map(([, args]) => [args.selector, args.text]),
    [
      ['id="companion-native-profile-username"', 'alice'],
      ['id="companion-native-profile-secret"', 'alice secret password'],
    ],
  );
});

test('relaunchCompanionApp and openCompanionRoute support both Android (adb) and iOS (xcrun simctl)', async () => {
  assert.equal(resolveCompanionPlatform({ PLATFORM: 'android' }), 'android');
  assert.equal(resolveCompanionPlatform({ ADB_SERIAL: 'emulator-5554' }), 'android');
  assert.equal(resolveCompanionPlatform({ IOS_SIMULATOR: 'SIM-1' }), 'ios');

  // Android relaunch + deep link
  const androidCalls = [];
  const androidRelaunch = await relaunchCompanionApp({
    env: { PLATFORM: 'android', ADB_SERIAL: 'emulator-5554', BUNDLE_ID: 'net.siteed.farmslot.dev' },
    runCommand: (cmd, args) => androidCalls.push(['exec', cmd, args]),
    openAndroid: async (serial, bundleId, opts) =>
      androidCalls.push(['openAndroid', serial, bundleId, opts]),
  });
  assert.deepEqual(androidRelaunch, {
    platform: 'android',
    serial: 'emulator-5554',
    bundleId: 'net.siteed.farmslot.dev',
  });
  assert.deepEqual(androidCalls, [
    [
      'exec',
      'adb',
      ['-s', 'emulator-5554', 'shell', 'am', 'force-stop', 'net.siteed.farmslot.dev'],
    ],
    ['openAndroid', 'emulator-5554', 'net.siteed.farmslot.dev', { waitForBridge: false }],
  ]);

  const androidOpenCalls = [];
  const androidOpened = openCompanionRoute('/connection', {
    env: { ANDROID_SERIAL: 'pixel-9', FARMSLOT_RECIPE_APP_ID: 'net.siteed.farmslot.development' },
    openAndroid: (serial, bundleId, url) => androidOpenCalls.push([serial, bundleId, url]),
  });
  assert.equal(androidOpened.platform, 'android');
  assert.deepEqual(androidOpenCalls, [
    ['pixel-9', 'net.siteed.farmslot.development', 'farmslot-development:///connection'],
  ]);

  // iOS relaunch + deep link
  const iosCalls = [];
  const iosRelaunch = await relaunchCompanionApp({
    env: { PLATFORM: 'ios', IOS_SIMULATOR: 'SIM-UDID' },
    runCommand: (cmd, args) => iosCalls.push(['exec', cmd, args]),
    openIos: async (sim, opts) => iosCalls.push(['openIos', sim, opts]),
  });
  assert.deepEqual(iosRelaunch, {
    platform: 'ios',
    simulator: 'SIM-UDID',
    bundleId: 'net.siteed.farmslot.development',
  });
  assert.deepEqual(iosCalls, [
    ['exec', 'xcrun', ['simctl', 'terminate', 'SIM-UDID', 'net.siteed.farmslot.development']],
    ['openIos', 'SIM-UDID', { waitForBridge: false }],
  ]);

  const iosOpenCalls = [];
  const iosOpened = openCompanionRoute('/connection', {
    env: { IOS_SIMULATOR: 'SIM-UDID' },
    runCommand: (cmd, args) => iosOpenCalls.push([cmd, args]),
  });
  assert.equal(iosOpened.platform, 'ios');
  assert.deepEqual(iosOpenCalls, [
    ['xcrun', ['simctl', 'openurl', 'SIM-UDID', 'farmslot-development:///connection']],
  ]);
});
