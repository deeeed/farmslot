import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertCommandCenterOriginMatches,
  assertPasswordSignInCompleted,
  assertPostOnboardingSignInState,
  assertTabGatewayUrlMatches,
  parseLoginArgs,
  resolveLoginCredential,
  resolveLoginGatewayUrl,
  waitAcrossNavigation,
  withCdpConnection,
} from './cdp.mjs';

test('cdp login verifies the Command Center origin before reading or submitting credentials', () => {
  // Configured UI origin is allowed.
  assert.doesNotThrow(() =>
    assertCommandCenterOriginMatches(
      'http://localhost:5174/#doctor',
      'http://localhost:5174',
      'ws://127.0.0.1:7777/ws',
    ),
  );
  // Same-origin gateway-served Command Center is allowed.
  assert.doesNotThrow(() =>
    assertCommandCenterOriginMatches(
      'https://gw.example/#doctor',
      'http://localhost:5174',
      'wss://gw.example/ws',
    ),
  );
  // Desktop origin is allowed ONLY when explicitly supplied independently of page JS.
  assert.doesNotThrow(() =>
    assertCommandCenterOriginMatches(
      'http://127.0.0.1:49152/settings',
      'http://localhost:5174',
      'wss://gw.example/ws',
      { expectedDesktopOrigin: 'http://127.0.0.1:49152' },
    ),
  );
  // Arbitrary loopback ports are refused even if page JS claims window.farmslotDesktop.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://127.0.0.1:49152/settings',
        'http://localhost:5174',
        'wss://gw.example/ws',
        { isDesktop: true },
      ),
    /does not match expected Command Center origin.*FARMSLOT_DESKTOP_ORIGIN/,
  );
  // A different loopback port than expectedDesktopOrigin is refused.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://127.0.0.1:49999/settings',
        'http://localhost:5174',
        'wss://gw.example/ws',
        { expectedDesktopOrigin: 'http://127.0.0.1:49152' },
      ),
    /does not match expected Command Center origin/,
  );
  // Unrelated web origins, file:// pages, and non-matching localhost ports are refused.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'https://evil.example/#doctor',
        'http://localhost:5174',
        'wss://gw.example/ws',
      ),
    /does not match expected Command Center origin/,
  );
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'file:///tmp/fake.html#doctor',
        'http://localhost:5174',
        'ws://127.0.0.1:7777/ws',
      ),
    /not an allowed Command Center origin/,
  );
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://127.0.0.1:49152/#doctor',
        'http://localhost:5174',
        'wss://gw.example/ws',
      ),
    /does not match expected Command Center origin/,
  );
});

test('cdp password login refuses onboarding auto-connect without submission and requires a new device session', () => {
  assert.doesNotThrow(() => assertPostOnboardingSignInState({ status: 'needs_auth' }, 'password'));
  assert.throws(
    () => assertPostOnboardingSignInState({ status: 'connected' }, 'password'),
    /without prompting for password sign-in/,
  );
  assert.throws(() => assertPostOnboardingSignInState(null, 'password'), /Timed out/);

  assert.doesNotThrow(() =>
    assertPasswordSignInCompleted(null, { authenticated: true, sessionId: 'a'.repeat(32) }),
  );
  assert.doesNotThrow(() =>
    assertPasswordSignInCompleted('a'.repeat(32), {
      authenticated: true,
      sessionId: 'b'.repeat(32),
    }),
  );
  assert.throws(
    () => assertPasswordSignInCompleted(null, { authenticated: false, sessionId: null }),
    /did not reach an authenticated connection/,
  );
  assert.throws(
    () => assertPasswordSignInCompleted(null, { authenticated: true, sessionId: null }),
    /did not produce an active device session/,
  );
  assert.throws(
    () =>
      assertPasswordSignInCompleted('a'.repeat(32), {
        authenticated: true,
        sessionId: 'a'.repeat(32),
      }),
    /did not create a new device session/,
  );
});

test('cdp login verifies the pinned tab gateway URL including routing queries before entering any credential', () => {
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches('ws://127.0.0.1:7777/ws', 'ws://127.0.0.1:7777'),
  );
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches('wss://gw.example/ws/', 'wss://gw.example/ws'),
  );
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches(
      'ws://127.0.0.1:7777/?route=alpha',
      'ws://127.0.0.1:7777/ws?route=alpha',
    ),
  );
  assert.throws(
    () =>
      assertTabGatewayUrlMatches(
        'wss://gw.example/ws?route=alpha',
        'wss://gw.example/ws?route=beta',
      ),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('wss://gw.example/ws?route=alpha', 'wss://gw.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://127.0.0.1:8888/ws', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://192.168.1.50:7777/ws', 'wss://gw.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL \(unset\) does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('not-a-url', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL \(not-a-url\) does not match/,
  );
});

test('cdp password login honors FARMSLOT_GATEWAY_PROFILE and never falls back to localhost silently', async () => {
  const passwordArgs = parseLoginArgs(['doctor', '--password-stdin']);

  const resolvedFromProfile = await resolveLoginGatewayUrl(
    passwordArgs,
    { FARMSLOT_GATEWAY_PROFILE: 'remote-prod' },
    async (requestedUrl, profileName) => {
      assert.equal(requestedUrl, undefined);
      assert.equal(profileName, 'remote-prod');
      return 'wss://prod.example/ws';
    },
  );
  assert.equal(resolvedFromProfile, 'wss://prod.example/ws');

  const resolvedFromEnv = await resolveLoginGatewayUrl(passwordArgs, {
    FARMSLOT_GATEWAY: 'wss://explicit.example/ws',
  });
  assert.equal(resolvedFromEnv, 'wss://explicit.example/ws');

  await assert.rejects(
    () => resolveLoginGatewayUrl(passwordArgs, {}),
    /requires FARMSLOT_GATEWAY or FARMSLOT_GATEWAY_PROFILE/,
  );
});

test('cdp waitAcrossNavigation retries across context-destroyed reload errors and stops immediately on non-transient errors', async () => {
  let attempts = 0;
  let clock = 0;
  const result = await waitAcrossNavigation(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('Execution context was destroyed.');
      if (attempts === 2) throw new Error('Cannot find context with specified id');
      if (attempts === 3) return false;
      return { status: 'needs_auth' };
    },
    {
      timeoutMs: 2_000,
      intervalMs: 100,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.equal(attempts, 4);
  assert.deepEqual(result, { status: 'needs_auth' });

  // Non-transient errors (e.g. URL mismatch) must fail immediately without retrying.
  let mismatchAttempts = 0;
  await assert.rejects(
    () =>
      waitAcrossNavigation(
        async () => {
          mismatchAttempts += 1;
          throw new Error('pinned tab gateway URL does not match');
        },
        {
          timeoutMs: 2_000,
          intervalMs: 100,
          now: () => 0,
          sleep: async () => {},
        },
      ),
    /pinned tab gateway URL does not match/,
  );
  assert.equal(mismatchAttempts, 1);
});

test('cdp withCdpConnection always closes sockets when navigation probes reject', async () => {
  let opened = 0;
  let closed = 0;
  const fakeConnect = async () => {
    opened += 1;
    return {
      call: async () => {
        throw new Error('Execution context was destroyed.');
      },
      close: () => {
        closed += 1;
      },
    };
  };

  let attempt = 0;
  let clock = 0;
  const result = await waitAcrossNavigation(
    async () => {
      attempt += 1;
      if (attempt < 3) {
        return await withCdpConnection(fakeConnect, 'ws://127.0.0.1:9323/devtools/page/1', (c) =>
          c.call('Runtime.evaluate'),
        );
      }
      return await withCdpConnection(
        async () => {
          opened += 1;
          return {
            call: async () => ({ status: 'needs_auth' }),
            close: () => {
              closed += 1;
            },
          };
        },
        'ws://127.0.0.1:9323/devtools/page/1',
        (c) => c.call('Runtime.evaluate'),
      );
    },
    {
      timeoutMs: 1_000,
      intervalMs: 50,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.deepEqual(result, { status: 'needs_auth' });
  assert.equal(opened, 3);
  assert.equal(closed, 3);
});

test('cdp login parses --username with --password-stdin and --password-file while refusing raw argv passwords', () => {
  assert.deepEqual(parseLoginArgs(['doctor']), {
    hash: 'doctor',
    username: undefined,
    passwordStdin: false,
    passwordFile: undefined,
  });

  assert.deepEqual(parseLoginArgs(['doctor', '--username', 'alice', '--password-stdin']), {
    hash: 'doctor',
    username: 'alice',
    passwordStdin: true,
    passwordFile: undefined,
  });

  assert.deepEqual(parseLoginArgs(['doctor', '--password-file', '/tmp/pw', '--username', 'bob']), {
    hash: 'doctor',
    username: 'bob',
    passwordStdin: false,
    passwordFile: '/tmp/pw',
  });

  // Never accept raw passwords in argv or conflicting sources.
  assert.throws(() => parseLoginArgs(['doctor', '--password', 'secret']), /usage: cdp\.mjs login/);
  assert.throws(
    () => parseLoginArgs(['doctor', '--password-stdin', '--password-file', '/tmp/pw']),
    /either --password-stdin or --password-file/,
  );
  assert.throws(() => parseLoginArgs([]), /usage: cdp\.mjs login/);
});

test('cdp login resolves password from stdin or fixture file without requiring a token profile', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cdp-login-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Stdin password preserves internal and trailing spaces, stripping only the final line ending.
  const fromStdin = resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
    readStdin: () => '  my passphrase  \n',
  });
  assert.deepEqual(fromStdin, { secret: '  my passphrase  ', mode: 'password' });

  // Fixture file password works with no FARMSLOT_GATEWAY_PROFILE token.
  const filePath = join(dir, 'password.txt');
  writeFileSync(filePath, 'fixture password\r\n', 'utf8');
  const fromFile = resolveLoginCredential(
    parseLoginArgs(['doctor', '--password-file', filePath, '--username', 'owner']),
    null,
  );
  assert.deepEqual(fromFile, { secret: 'fixture password', mode: 'password' });

  // Empty password input is refused.
  assert.throws(
    () =>
      resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
        readStdin: () => '\n',
      }),
    /Password input cannot be empty/,
  );

  // Token profile remains the default when no password flag is provided.
  assert.deepEqual(resolveLoginCredential(parseLoginArgs(['doctor']), { token: 'fs_tok_123' }), {
    secret: 'fs_tok_123',
    mode: 'token',
  });

  // Missing both token profile and password input fails clearly.
  assert.throws(
    () => resolveLoginCredential(parseLoginArgs(['doctor']), null),
    /--password-stdin, or --password-file/,
  );
});
