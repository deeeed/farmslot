import assert from 'node:assert/strict';
import test from 'node:test';

import { AcpRpcError } from '@farmslot/agent-runtime/native/acp-rpc';
import { RUNNER_AUTH_REQUIRED_CODE } from '@farmslot/agent-runtime/native/auth-error';

import { GatewayMethodError } from '../../core/method-error.js';

import { assertNativeRunnerAuthReady, classifyRunnerAuthRequiredError } from './auth-preflight.js';

test('assertNativeRunnerAuthReady rejects signed-out runners with RUNNER_AUTH_REQUIRED and login remediation', async () => {
  await assert.rejects(
    assertNativeRunnerAuthReady(
      { runner: 'antigravity', executionNodeId: 'macpro' },
      {
        observe: async () => ({
          runner: 'antigravity',
          installed: true,
          login: 'signed-out',
          mode: 'unknown',
          identityQuality: 'unavailable',
          observedAt: new Date().toISOString(),
        }),
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof GatewayMethodError);
      assert.equal(error.code, RUNNER_AUTH_REQUIRED_CODE);
      assert.match(error.message, /antigravity on macpro requires authentication/i);
      assert.match(error.userAction ?? '', /macpro/);
      assert.match(error.userAction ?? '', /agy acp --login/);
      return true;
    },
  );
});

test('assertNativeRunnerAuthReady passes authenticated and unavailable observations', async () => {
  for (const login of ['authenticated', 'unavailable'] as const) {
    await assertNativeRunnerAuthReady(
      { runner: 'codex', executionNodeId: 'mini' },
      {
        observe: async () => ({
          runner: 'codex',
          installed: true,
          login,
          mode: 'unknown',
          identityQuality: 'unavailable',
          observedAt: new Date().toISOString(),
        }),
      },
    );
  }
});

test('classifyRunnerAuthRequiredError maps only structured auth errors and ignores incidental prose', () => {
  const acpError = classifyRunnerAuthRequiredError({
    error: new AcpRpcError(-32000, 'Please sign in to Antigravity'),
    runner: 'antigravity',
    node: 'macpro',
  });
  assert.ok(acpError instanceof GatewayMethodError);
  assert.equal(acpError.code, RUNNER_AUTH_REQUIRED_CODE);
  assert.match(acpError.message, /Please sign in to Antigravity/);
  assert.match(acpError.userAction ?? '', /macpro.*`agy acp --login`/);

  const structuredProfileError = classifyRunnerAuthRequiredError({
    errorCode: RUNNER_AUTH_REQUIRED_CODE,
    runner: 'claude',
    node: 'macwork',
    profileId: 'work-profile',
    detail: 'Selected native profile is not signed in',
  });
  assert.ok(structuredProfileError instanceof GatewayMethodError);
  assert.equal(structuredProfileError.code, RUNNER_AUTH_REQUIRED_CODE);
  assert.match(
    structuredProfileError.userAction ?? '',
    /claude profile "work-profile" on macwork.*`claude auth login`/,
  );

  // IPC-deserialized plain Error and replay info.error must not double-prefix the auth message.
  const ipcError = classifyRunnerAuthRequiredError({
    error: Object.assign(
      new Error('Native runner antigravity on macpro requires authentication: Please sign in'),
      { code: RUNNER_AUTH_REQUIRED_CODE },
    ),
    runner: 'antigravity',
    node: 'macpro',
  });
  assert.ok(ipcError instanceof GatewayMethodError);
  assert.equal(
    ipcError.message,
    'Native runner antigravity on macpro requires authentication: Please sign in',
  );

  const replayError = classifyRunnerAuthRequiredError({
    errorCode: RUNNER_AUTH_REQUIRED_CODE,
    detail: 'Native runner claude on local requires authentication: CLI is not signed in',
    runner: 'claude',
    node: 'local',
  });
  assert.ok(replayError instanceof GatewayMethodError);
  assert.equal(
    replayError.message,
    'Native runner claude on local requires authentication: CLI is not signed in',
  );

  // Free-form text mentioning "not logged in" or "Please sign in" must NOT classify as RUNNER_AUTH_REQUIRED.
  assert.equal(
    classifyRunnerAuthRequiredError({
      error: new Error('Bootstrap error: gh CLI is not logged in'),
      runner: 'claude',
      node: 'macwork',
    }),
    undefined,
  );
  assert.equal(
    classifyRunnerAuthRequiredError({
      error: new Error('Native runner exited: code=1, signal=null'),
      runner: 'antigravity',
      node: 'macpro',
    }),
    undefined,
  );
});
