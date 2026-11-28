import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AcpRpcError } from './acp-rpc.js';
import {
  detectNativeAuthFailureDetail,
  formatRunnerAuthUserAction,
  formatRunnerLoginCommand,
  isNativeRunnerAuthError,
  NativeRunnerAuthError,
  RUNNER_AUTH_REQUIRED_CODE,
} from './auth-error.js';
import { NativeSessionManager } from './manager.js';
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
    formatRunnerAuthUserAction('pi', 'mini', nativeRunnerLoginSpec('pi')),
    /mini.*`pi`.*`\/login`/,
  );
});

test('detectNativeAuthFailureDetail recognizes ACP -32000, nested causes, CLI diagnostics, and redacts secrets', () => {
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
      error: new Error('Native runner exited: code=1, signal=null'),
      stderrTail: [
        'Error: Not logged in. Please run `claude auth login` (Bearer secret-token-123)',
      ],
    }),
    'Error: Not logged in. Please run `claude auth login` (Bearer [redacted])',
  );
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new Error('Native runner emitted invalid JSON'),
      stdoutLines: ['Please sign in with ChatGPT by running codex login'],
    }),
    'Please sign in with ChatGPT by running codex login',
  );
  assert.equal(
    detectNativeAuthFailureDetail({
      error: new Error('Connection reset by peer'),
      stderrTail: ['temporary network glitch'],
    }),
    undefined,
  );
});

for (const mode of ['acp-32000', 'stderr-exit', 'stdout-exit'] as const) {
  test(`NativeSessionManager classifies unauthenticated antigravity startup (${mode}) as RUNNER_AUTH_REQUIRED`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `farmslot-auth-err-${mode}-`));
    const stateDir = join(root, 'state');
    const fakeAgy = join(root, 'agy');
    t.after(() => rmSync(root, { recursive: true, force: true }));

    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('1.5.12'); process.exit(0); }
if (${JSON.stringify(mode)} === 'stderr-exit') {
  process.stderr.write('Please sign in to Antigravity first\\n');
  process.exit(1);
}
if (${JSON.stringify(mode)} === 'stdout-exit') {
  process.stdout.write('Please sign in to Antigravity first\\n');
  process.exit(1);
}
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'oauth-personal' }] } });
  }
  if (m.method === 'session/new') {
    return send({ id: m.id, error: { code: -32000, message: 'Please sign in to Antigravity' } });
  }
});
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
  });
}
