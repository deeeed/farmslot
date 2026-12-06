import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { readSignInSecret } from '@farmslot/protocol';

import { nextSignInSecret, showSignInUsername, visibleSignInError } from './app-shell-sign-in.js';

const missing = { code: 'AUTH_FAILED', message: 'Gateway authentication failed: token_missing.' };

test('sign-in field: a first visit shows no gateway refusal until the person submits', () => {
  const base = { attempted: false, presentedCredential: false, localError: '' };
  assert.equal(visibleSignInError({ ...base, gatewayError: missing }), '');
  assert.equal(
    visibleSignInError({ ...base, attempted: true, gatewayError: missing }),
    missing.message,
  );
  assert.equal(
    visibleSignInError({ ...base, presentedCredential: true, gatewayError: missing }),
    missing.message,
  );
  const ended = { code: 'AUTH_SESSION_ENDED', message: 'Your device sign-in has ended.' };
  assert.equal(visibleSignInError({ ...base, gatewayError: ended }), ended.message);
  assert.equal(
    visibleSignInError({ ...base, localError: 'Sign out first.', gatewayError: null }),
    'Sign out first.',
  );
});

test('sign-in field: the username appears only when the gateway or the person asks', () => {
  const one = { passwordEnabled: true, passwordRequiresUsername: false, pairingEnabled: true };
  assert.equal(showSignInUsername(null, false, undefined), false);
  assert.equal(showSignInUsername(one, false, 'AUTH_FAILED'), false);
  assert.equal(
    showSignInUsername({ ...one, passwordRequiresUsername: true }, false, undefined),
    true,
  );
  assert.equal(showSignInUsername(one, true, undefined), true);
  assert.equal(showSignInUsername(one, false, 'PRINCIPAL_REQUIRED'), true);
});

test('sign-in field: one input reads tokens, pairing codes and passwords', () => {
  const token = `fs_${'a'.repeat(32)}_secret`;
  assert.deepEqual(readSignInSecret(` ${token} `), { credential: token });
  const code = 'Ab-_'.repeat(8);
  assert.deepEqual(readSignInSecret(code), { code });
  assert.deepEqual(readSignInSecret('my long password '), { password: 'my long password ' });
  // A typed username keeps tokens and codes; it only names the password's owner.
  assert.deepEqual(readSignInSecret(token, 'second'), { credential: token });
  assert.deepEqual(readSignInSecret(code, ' second '), { code });
  assert.deepEqual(readSignInSecret('my long password', ' second '), {
    password: 'my long password',
    principalId: 'second',
  });
});

test('cdp login helper targets the unified .auth-secret input without clicking removed .auth-mode tabs', () => {
  const cdpSource = readFileSync(new URL('../../../scripts/cdp.mjs', import.meta.url), 'utf8');
  const loginFnStart = cdpSource.indexOf('const VERIFIED_DOC_TOKEN_PROP');
  assert.ok(loginFnStart >= 0);
  const loginFnEnd = cdpSource.indexOf('async function gatewayRpc(', loginFnStart);
  assert.ok(loginFnEnd > loginFnStart);
  const loginFn = cdpSource.slice(loginFnStart, loginFnEnd);
  assert.doesNotMatch(loginFn, /\.auth-mode/);
  assert.doesNotMatch(loginFn, /'\.auth-input'/);
  assert.doesNotMatch(loginFn, /#connect=/);
  assert.doesNotMatch(loginFn, /hash\s*=\s*'doctor'/);
  assert.match(loginFn, /`@\$\{initialTab\.id\}`/);
  assert.match(loginFn, /farmslot\.gateway\.url/);
  assert.match(loginFn, /\.auth-secret/);
  assert.match(loginFn, /\.auth-username/);
  assert.match(cdpSource, /--password-stdin/);
  assert.match(cdpSource, /--password-file/);
  assert.match(cdpSource, /resolveLoginGatewayUrl\(loginArgs\)/);
  assert.match(cdpSource, /resolveTokenLoginGatewayTarget\(loginArgs\)/);
  // Every login path (onboarding, desktop password handoff + browser, desktop token, direct browser)
  // must verify the pinned tab's origin, document identity & gateway URL in a single bound CDP session.
  const verifyCalls = loginFn.match(
    /await verifyAndSubmitInTab\(\s*tabTarget,\s*GATEWAY_URL,\s*'(?:browser|desktop)'/gu,
  );
  assert.equal(verifyCalls?.length, 5);
  assert.match(cdpSource, /assertCommandCenterOriginMatches/);
  assert.match(cdpSource, /runInVerifiedDocumentSession/);
  assert.match(cdpSource, /assertPostOnboardingSignInState/);
  assert.match(cdpSource, /assertPasswordSignInCompleted/);

  // Keep .auth-input exclusive to the credential field so no caller ever fills the username box.
  const shellSource = [
    './app-shell.ts',
    './app-shell/auth-renderers.ts',
    './app-shell/auth-controller.ts',
    './app-shell/connection-bridge.ts',
  ]
    .map((rel) => readFileSync(new URL(rel, import.meta.url), 'utf8'))
    .join('\n');
  assert.doesNotMatch(shellSource, /class="auth-input auth-username"/);
  assert.match(shellSource, /class="auth-username"/);
  assert.match(shellSource, /class="auth-input auth-secret"/);
  assert.match(shellSource, /presentedCredential:\s*gateway\.presentedSignInProof/);
  assert.match(shellSource, /(?:this|host)\.authSecret\s*=\s*nextSignInSecret\(/);
  assert.match(shellSource, /authDraftGatewayUrl\s*!==\s*gateway\.gatewayUrl/);
});

test('sign-in field: clears the typed password when authentication succeeds or gateway URL changes while keeping it for same-gateway retries', () => {
  const password = 'correct horse battery staple';
  const primary = 'wss://primary.example/ws';
  const fallback = 'wss://fallback.example/ws';
  // Entering connected clears the in-memory password so it never lingers or reappears later.
  assert.equal(
    nextSignInSecret(password, 'connecting', 'connected', undefined, primary, primary),
    '',
  );
  assert.equal(
    nextSignInSecret(password, 'auth_required', 'connected', undefined, primary, primary),
    '',
  );
  // Changing target gateway URL (e.g. failover to fallback candidate) clears the draft password.
  assert.equal(
    nextSignInSecret(password, 'connecting', 'auth_required', 'AUTH_REQUIRED', primary, fallback),
    '',
  );
  assert.equal(
    nextSignInSecret(password, 'auth_required', 'auth_required', 'AUTH_FAILED', primary, fallback),
    '',
  );
  // Same-gateway failed attempts and username retries preserve the typed secret.
  assert.equal(
    nextSignInSecret(password, 'connecting', 'auth_required', 'AUTH_FAILED', primary, primary),
    password,
  );
  assert.equal(
    nextSignInSecret(
      password,
      'connecting',
      'auth_required',
      'PRINCIPAL_REQUIRED',
      primary,
      primary,
    ),
    password,
  );
  assert.equal(
    nextSignInSecret(
      password,
      'auth_required',
      'auth_required',
      'AUTH_SESSION_ENDED',
      primary,
      primary,
    ),
    password,
  );
  // Session-ended transitions clear any stale input.
  assert.equal(
    nextSignInSecret(
      password,
      'connected',
      'auth_required',
      'AUTH_SESSION_ENDED',
      primary,
      primary,
    ),
    '',
  );
});
