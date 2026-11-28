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

test('classifyRunnerAuthRequiredError maps ACP -32000 and CLI login diagnostics to RUNNER_AUTH_REQUIRED', () => {
  const acpError = classifyRunnerAuthRequiredError({
    error: new AcpRpcError(-32000, 'Please sign in to Antigravity'),
    runner: 'antigravity',
    node: 'macpro',
  });
  assert.ok(acpError instanceof GatewayMethodError);
  assert.equal(acpError.code, RUNNER_AUTH_REQUIRED_CODE);
  assert.match(acpError.message, /Please sign in to Antigravity/);
  assert.match(acpError.userAction ?? '', /macpro.*`agy acp --login`/);

  const claudeStderr = classifyRunnerAuthRequiredError({
    error: new Error('Native runner exited: code=1, signal=null'),
    stderrTail: ['Not logged in · Please run /login'],
    runner: 'claude',
    node: 'macwork',
  });
  assert.ok(claudeStderr instanceof GatewayMethodError);
  assert.equal(claudeStderr.code, RUNNER_AUTH_REQUIRED_CODE);
  assert.match(claudeStderr.userAction ?? '', /macwork.*`claude auth login`/);

  const codexStderr = classifyRunnerAuthRequiredError({
    error: new Error('Native runner exited: code=1, signal=null'),
    stderrTail: ['Authentication is required. Run codex login.'],
    runner: 'codex',
    node: 'mini',
  });
  assert.ok(codexStderr instanceof GatewayMethodError);
  assert.equal(codexStderr.code, RUNNER_AUTH_REQUIRED_CODE);
  assert.match(codexStderr.userAction ?? '', /mini.*`codex login`/);

  assert.equal(
    classifyRunnerAuthRequiredError({
      error: new Error('Native runner exited: code=1, signal=null'),
      stderrTail: ['Out of memory'],
      runner: 'antigravity',
      node: 'macpro',
    }),
    undefined,
  );
});
