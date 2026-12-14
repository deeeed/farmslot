import assert from 'node:assert/strict';
import test from 'node:test';

import type { Principal } from '@farmslot/protocol';

import { runWithSessionOriginator } from '../security/work-originator.js';

import { nativeRouteError, nativeSessionRoute } from './native-session.js';

test('native RPC fails closed without an authenticated pinned profile owner', async () => {
  const principal: Principal = {
    id: 'untrusted',
    subject: { type: 'person', displayName: 'Untrusted' },
    roles: [],
  };
  await assert.rejects(
    runWithSessionOriginator(principal, () =>
      nativeSessionRoute('native.session.continueWorker', { runId: 'run' }, principal),
    ),
    /requires an administrator/,
  );
  await assert.rejects(
    nativeSessionRoute('native.session.list', {}, principal),
    /authenticated owner/,
  );
  await assert.rejects(
    nativeSessionRoute('native.session.create', { runner: 'codex', cwd: '/tmp' }, principal),
    /authenticated owner/,
  );
});

test('a failed profile sample reaches clients as profiles unavailable, not a session error', () => {
  const error = nativeRouteError(
    Object.assign(new Error('Native account profiles are unavailable on this node.'), {
      code: 'NATIVE_PROFILES_UNAVAILABLE',
    }),
  );
  assert.equal(error.code, 'NATIVE_PROFILES_UNAVAILABLE');
  assert.equal(nativeRouteError(new Error('boom')).code, 'NATIVE_SESSION_ERROR');
});

test('the gateway preserves native runtime-skew errors from execution nodes', () => {
  const error = nativeRouteError(
    Object.assign(new Error('Native host runtime version skew'), {
      code: 'NATIVE_HOST_VERSION_SKEW',
    }),
  );
  assert.equal(error.code, 'NATIVE_HOST_VERSION_SKEW');
});

test('nativeSessionRoute rejects invalid or blocked env overrides before execution', async () => {
  const principal: Principal = {
    id: 'owner-1',
    subject: { type: 'person', displayName: 'Owner' },
    roles: [],
  };
  await assert.rejects(
    runWithSessionOriginator(principal, () =>
      nativeSessionRoute(
        'native.session.create',
        { runner: 'codex', cwd: '/tmp', env: { FARMSLOT_GATEWAY_TOKEN: 'secret' } },
        principal,
      ),
    ),
    { code: 'INVALID_PARAMS', message: /reserved and cannot be overridden/ },
  );
  await assert.rejects(
    runWithSessionOriginator(principal, () =>
      nativeSessionRoute(
        'native.session.create',
        { runner: 'codex', cwd: '/tmp', env: { 'BAD-NAME': '1' } },
        principal,
      ),
    ),
    { code: 'INVALID_PARAMS', message: /Invalid environment variable name/ },
  );
  await assert.rejects(
    runWithSessionOriginator(principal, () =>
      nativeSessionRoute(
        'native.session.ensure',
        { runner: 'codex', cwd: '/tmp', env: ['NOT=A_MAP'] },
        principal,
      ),
    ),
    { code: 'INVALID_PARAMS', message: /map of KEY -> VALUE/i },
  );
});
