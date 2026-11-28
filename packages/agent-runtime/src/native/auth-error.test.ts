import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AcpRpcError } from './acp-rpc.js';
import {
  detectNativeAuthFailureDetail,
  formatRunnerAuthMessage,
  formatRunnerAuthUserAction,
  formatRunnerLoginCommand,
  formatTerminalDiagnostics,
  isNativeRunnerAuthError,
  NativeRunnerAuthError,
  RUNNER_AUTH_REQUIRED_CODE,
} from './auth-error.js';
import { NativeSessionManager } from './manager.js';
import { JsonLineProcess } from './process.js';
import { nativeRunnerLoginSpec } from './registry.js';

test('nativeRunnerLoginSpec formats actionable login commands from the shared registry', () => {
  assert.equal(
    formatRunnerLoginCommand('antigravity', nativeRunnerLoginSpec('antigravity')),
    'agy acp --login',
  );
  assert.equal(
    formatRunnerLoginCommand('claude', nativeRunnerLoginSpec('claude')),
    'claude auth login',
  );
  assert.equal(formatRunnerLoginCommand('codex', nativeRunnerLoginSpec('codex')), 'codex login');
  assert.match(
    formatRunnerAuthUserAction('antigravity', 'macpro', nativeRunnerLoginSpec('antigravity')),
    /macpro.*`agy acp --login`/,
  );
  assert.match(
    formatRunnerAuthUserAction('claude', 'macpro', nativeRunnerLoginSpec('claude'), {
      profileId: 'work-acct',
    }),
    /claude profile "work-acct" on macpro.*`claude auth login`/,
  );
  assert.match(
    formatRunnerAuthUserAction('pi', 'mini', nativeRunnerLoginSpec('pi')),
    /mini.*`pi`.*`\/login`/,
  );
});

test('detectNativeAuthFailureDetail trusts only structured auth errors and ignores incidental prose', () => {
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new AcpRpcError(-32000, 'Please sign in to Antigravity'),
    }),
    'Please sign in to Antigravity',
  );
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new Error('Launch failed', {
        cause: new AcpRpcError(-32000, 'Authentication required'),
      }),
    }),
    'Authentication required',
  );
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new NativeRunnerAuthError({
        runner: 'antigravity',
        node: 'macpro',
        detail: 'CLI is not signed in',
      }),
    }),
    'CLI is not signed in',
  );
  // Incidental text mentioning "not logged in" or "Please sign in" must NEVER produce RUNNER_AUTH_REQUIRED.
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new Error('GitHub bootstrap failed: gh is not logged in'),
    }),
    undefined,
  );
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new Error('Please sign in to your npm registry'),
    }),
    undefined,
  );
  assert.equal(
    formatTerminalDiagnostics(['Error: gh is not logged in (Bearer secret-token-123)']),
    'Error: gh is not logged in (Bearer [redacted])',
  );
  // IPC-deserialized plain Error with RUNNER_AUTH_REQUIRED code must not double-prefix.
  const ipcDeserialized = Object.assign(
    new Error('Native runner antigravity on macpro requires authentication: Please sign in'),
    { code: RUNNER_AUTH_REQUIRED_CODE },
  );
  assert.equal(detectNativeAuthFailureDetail({ error: ipcDeserialized }), 'Please sign in');
  assert.equal(
    formatRunnerAuthMessage({
      runner: 'antigravity',
      node: 'macpro',
      detail: ipcDeserialized.message,
    }),
    'Native runner antigravity on macpro requires authentication: Please sign in',
  );
});

test('JsonLineProcess omits oversized invalid stdout lines instead of slicing before redacting', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-oversized-stdout-'));
  const script = join(root, 'emit-oversized');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const secret = 'sk-ant-oversizedBoundarySecret999999';
  const padding = 'x'.repeat(4085);
  writeFileSync(
    script,
    `#!/bin/sh
printf '%s%s\\n' '${padding}' '${secret}'
exit 1
`,
  );
  chmodSync(script, 0o700);

  let exitError: (Error & { stdoutLines?: string[] }) | undefined;
  await new Promise<void>((resolve) => {
    const proc = new JsonLineProcess(
      script,
      [],
      { cwd: root, env: { ...process.env, TEST_API_KEY: secret } },
      () => {},
      (error) => {
        exitError = error as Error & { stdoutLines?: string[] };
        resolve();
      },
    );
    assert.ok(proc);
  });

  assert.ok(exitError);
  assert.deepEqual(exitError.stdoutLines, ['[stdout line omitted: too long]']);
  assert.equal(exitError.message.includes('sk-ant-'), false);
});

test('NativeSessionManager classifies structured ACP -32000 startup failure and preserves errorCode across idempotent replay', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-auth-err-acp-'));
  const stateDir = join(root, 'state');
  const fakeAgy = join(root, 'agy');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    fakeAgy,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then
    echo "1.5.12"
    exit 0
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([^,}]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"authMethods":[{"id":"oauth-personal"}]}}\\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Please sign in to Antigravity"}}\\n' "$id"
      ;;
  esac
done
`,
  );
  chmodSync(fakeAgy, 0o700);

  const manager = new NativeSessionManager(stateDir, 'macpro');
  const sessionId = randomUUID();
  let caught: unknown;
  try {
    await manager.ensure(
      'owner-auth-test',
      { sessionId, runner: 'antigravity', model: 'gemini-4-neon-high', cwd: root },
      undefined,
      undefined,
      fakeAgy,
    );
  } catch (error) {
    caught = error;
  }

  assert.ok(
    caught instanceof NativeRunnerAuthError,
    `expected NativeRunnerAuthError, got ${String(caught)}`,
  );
  assert.ok(isNativeRunnerAuthError(caught));
  assert.equal(caught.code, RUNNER_AUTH_REQUIRED_CODE);
  assert.match(caught.message, /antigravity on macpro requires authentication/i);
  assert.match(caught.userAction, /macpro/);
  assert.match(caught.userAction, /agy acp --login/);

  const snapshot = manager.read('owner-auth-test', sessionId);
  assert.equal(snapshot.session.state, 'failed');
  assert.equal(snapshot.session.error, caught.message);
  assert.equal(snapshot.session.errorCode, RUNNER_AUTH_REQUIRED_CODE);
  assert.equal(snapshot.session.errorUserAction, caught.userAction);

  // Idempotent replay returns the saved failed reservation with structured errorCode intact.
  const replayed = await manager.ensure(
    'owner-auth-test',
    { sessionId, runner: 'antigravity', model: 'gemini-4-neon-high', cwd: root },
    undefined,
    undefined,
    fakeAgy,
  );
  assert.equal(replayed.state, 'failed');
  assert.equal(replayed.errorCode, RUNNER_AUTH_REQUIRED_CODE);
  assert.equal(replayed.errorUserAction, caught.userAction);
});

test('NativeSessionManager preserves non-auth startup error with redacted diagnostics without misclassifying as RUNNER_AUTH_REQUIRED', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-non-auth-err-'));
  const stateDir = join(root, 'state');
  const fakeAgy = join(root, 'agy');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    fakeAgy,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then
    echo "1.5.12"
    exit 0
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([^,}]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf 'Auxiliary tool is not logged in\\n' >&2
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32603,"message":"Auxiliary tool is not logged in"}}\\n' "$id"
      ;;
  esac
done
`,
  );
  chmodSync(fakeAgy, 0o700);

  const manager = new NativeSessionManager(stateDir, 'macpro');
  const sessionId = randomUUID();
  let caught: unknown;
  try {
    await manager.ensure(
      'owner-auth-test',
      { sessionId, runner: 'antigravity', model: 'gemini-4-neon-high', cwd: root },
      undefined,
      undefined,
      fakeAgy,
    );
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof AcpRpcError);
  assert.equal(caught.code, -32603);
  assert.equal(isNativeRunnerAuthError(caught), false);
  assert.match(caught.message, /Auxiliary tool is not logged in/);
  const snapshot = manager.read('owner-auth-test', sessionId);
  assert.equal(snapshot.session.state, 'failed');
  assert.equal(snapshot.session.errorCode, undefined);
  assert.equal(snapshot.session.errorUserAction, undefined);
});

test('NativeSessionManager clears stale errorCode/errorUserAction when a resumed session later succeeds', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-clear-stale-auth-'));
  const stateDir = join(root, 'state');
  const fakeAgy = join(root, 'agy');
  const signedInFlag = join(root, 'signed-in');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    fakeAgy,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then
    echo "1.5.12"
    exit 0
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([^,}]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\\n' "$id"
      ;;
    *'"method":"session/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessions":[]}}\\n' "$id"
      ;;
    *'"method":"session/new"'*)
      if [ -f "${signedInFlag}" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"conv-1","modes":{"currentModeId":"default","availableModes":[{"id":"default"}]},"models":{"currentModelId":"gemini-4-neon-high","availableModels":[{"modelId":"gemini-4-neon-high"}]},"configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"}]},{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"high","name":"High"}]}]}}\\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Please sign in"}}\\n' "$id"
      fi
      ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"}]},{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"high","name":"High"}]}]}}\\n' "$id"
      ;;
    *'"method":"session/set_'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\\n' "$id"
      ;;
  esac
done
`,
  );
  chmodSync(fakeAgy, 0o700);

  const manager = new NativeSessionManager(stateDir, 'macpro');
  const firstId = randomUUID();
  await assert.rejects(
    manager.ensure(
      'owner-clear',
      { sessionId: firstId, runner: 'antigravity', model: 'gemini-4-neon-high', cwd: root },
      undefined,
      undefined,
      fakeAgy,
    ),
    NativeRunnerAuthError,
  );
  assert.equal(manager.read('owner-clear', firstId).session.errorCode, RUNNER_AUTH_REQUIRED_CODE);

  // After signing in, a new session starts cleanly with no stale error metadata.
  writeFileSync(signedInFlag, '1');
  const secondId = randomUUID();
  const started = await manager.ensure(
    'owner-clear',
    { sessionId: secondId, runner: 'antigravity', model: 'gemini-4-neon-high', cwd: root },
    undefined,
    undefined,
    fakeAgy,
  );
  assert.equal(started.state, 'idle');
  assert.equal(started.error, undefined);
  assert.equal(started.errorCode, undefined);
  assert.equal(started.errorUserAction, undefined);
  await manager.close('owner-clear', secondId);
});
