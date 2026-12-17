import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { claudeNativeAdapter } from './claude.js';
import { cursorNativeAdapter } from './cursor.js';
import { decodeRequest } from './ipc.js';
import { isSafeReadOnlyToolPermission, SAFE_READ_ALLOWLIST_REASON } from './safe-read-approval.js';
import type { NativeEventInput } from './types.js';

function createFixtureWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-safe-read-'));
  const cwd = join(root, 'workspace');
  const copilotDir = join(root, 'copilot-runtime');
  const outsideDir = join(root, 'outside');
  const siblingPrefixDir = join(root, 'workspace-evil');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(copilotDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(siblingPrefixDir, { recursive: true });
  writeFileSync(join(cwd, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(cwd, '.env'), 'SECRET=1\n');
  writeFileSync(join(cwd, '.env.local'), 'LOCAL=1\n');
  writeFileSync(join(cwd, '.credentials.json'), '{"a":1}\n');
  writeFileSync(join(copilotDir, 'SOUL.md'), '# Soul\n');
  writeFileSync(join(copilotDir, 'MEMORY.md'), '# Memory\n');
  writeFileSync(join(copilotDir, 'bootstrap.md'), '# Bootstrap\n');
  writeFileSync(join(outsideDir, 'notes.txt'), 'private\n');
  writeFileSync(join(siblingPrefixDir, 'trap.txt'), 'trap\n');
  symlinkSync(join(outsideDir, 'notes.txt'), join(cwd, 'escape-link.txt'));
  symlinkSync(join(cwd, '.env'), join(cwd, 'harmless-link.txt'));
  symlinkSync(join(outsideDir, 'missing-target.txt'), join(cwd, 'dangling-link.txt'));
  return {
    root,
    cwd,
    copilotDir,
    outsideDir,
    siblingPrefixDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('isSafeReadOnlyToolPermission allows read/search inside cwd and safeReadRoots and blocks unsafe actions, escapes, and secrets', () => {
  const f = createFixtureWorkspace();
  try {
    // Allowed: ACP read/search in cwd and Co-Pilot bootstrap dir
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        safeReadRoots: [f.copilotDir],
        acpKind: 'read',
        toolInput: { path: 'src/index.ts' },
      }),
      true,
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        safeReadRoots: [f.copilotDir],
        acpKind: 'read',
        locations: [{ path: join(f.copilotDir, 'SOUL.md') }],
      }),
      true,
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        safeReadRoots: [f.copilotDir],
        acpKind: 'search',
        toolInput: { path: f.copilotDir, pattern: '*.md' },
      }),
      true,
    );

    // Allowed: Claude/Codex read-only tool names inside allowed roots
    for (const toolName of [
      'Read',
      'Glob',
      'Grep',
      'LS',
      'list_dir',
      'find_by_name',
      'view_file',
    ]) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          toolName,
          toolInput: { file_path: join(f.copilotDir, 'MEMORY.md') },
        }),
        true,
        `${toolName} should be allowed for MEMORY.md`,
      );
    }

    // Refused: non-read ACP kinds and non-read tools
    for (const acpKind of ['execute', 'edit', 'write', 'delete', 'move', 'fetch', 'web', 'other']) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          acpKind,
          toolInput: { path: 'src/index.ts' },
        }),
        false,
        `ACP kind ${acpKind} must be refused`,
      );
    }
    for (const toolName of ['Bash', 'Edit', 'Write', 'WebFetch', 'UnknownTool']) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          toolName,
          toolInput: { file_path: join(f.cwd, 'src', 'index.ts') },
        }),
        false,
        `Tool ${toolName} must be refused`,
      );
    }
    // Refused: shell command payload even if toolName looks harmless
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        toolName: 'Read',
        toolInput: { path: 'src/index.ts', command: 'cat src/index.ts' },
      }),
      false,
    );
    // Refused: missing concrete path or traversal pattern
    assert.equal(
      isSafeReadOnlyToolPermission({ cwd: f.cwd, acpKind: 'read', toolInput: {} }),
      false,
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        toolName: 'Glob',
        toolInput: { path: f.cwd, pattern: '../../etc/*' },
      }),
      false,
    );

    // Refused: paths outside roots, traversal, prefix collision, symlink escapes, dangling symlinks
    const escapedPaths = [
      join(f.outsideDir, 'notes.txt'),
      join(f.cwd, '..', 'outside', 'notes.txt'),
      join(f.siblingPrefixDir, 'trap.txt'),
      join(f.cwd, 'escape-link.txt'),
      join(f.cwd, 'harmless-link.txt'),
      join(f.cwd, 'dangling-link.txt'),
    ];
    for (const target of escapedPaths) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          acpKind: 'read',
          toolInput: { path: target },
        }),
        false,
        `Escaped path ${target} must be refused`,
      );
    }

    // Refused: secret and credential patterns even strictly inside cwd or safeReadRoots
    const secretPaths = [
      join(f.cwd, '.env'),
      join(f.cwd, '.env.local'),
      join(f.cwd, 'config', 'app-secret.json'),
      join(f.cwd, '.credentials.json'),
      join(f.cwd, 'auth-token.txt'),
      join(f.cwd, 'id_rsa'),
      join(f.cwd, 'id_ed25519.pub'),
      join(f.cwd, 'server.pem'),
      join(f.cwd, 'tls.key'),
      join(f.cwd, '.ssh', 'config'),
      join(f.cwd, '.gnupg', 'pubring.kbx'),
      join(f.cwd, '.aws', 'config'),
      join(f.cwd, 'key-rotation', 'npm.json'),
      join(f.copilotDir, '.env.production'),
    ];
    for (const target of secretPaths) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          acpKind: 'read',
          toolInput: { path: target },
        }),
        false,
        `Secret path ${target} must be refused`,
      );
    }
  } finally {
    f.cleanup();
  }
});

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for adapter event');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('ACP adapter in ask mode auto-approves safe bootstrap read with audit event and still asks for execute and .env', async () => {
  const f = createFixtureWorkspace();
  const soulPath = join(f.copilotDir, 'SOUL.md');
  const envPath = join(f.cwd, '.env');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let promptId;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'cursor_login' }] } });
  if (m.method === 'authenticate') return send({ id: m.id, result: {} });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'acp-safe-read', modes: { availableModes: [{ id: 'agent' }] } } });
  if (m.method === 'session/set_mode') return send({ id: m.id, result: {} });
  if (m.method === 'session/prompt') {
    promptId = m.id;
    const text = m.params.prompt[0].text;
    if (text === 'safe-bootstrap') {
      return send({
        id: 101,
        method: 'session/request_permission',
        params: {
          sessionId: 'acp-safe-read',
          toolCall: { toolCallId: 'tc-soul', title: 'Read SOUL.md', kind: 'read', locations: [{ path: ${JSON.stringify(soulPath)} }] },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
    if (text === 'run-shell') {
      return send({
        id: 102,
        method: 'session/request_permission',
        params: {
          sessionId: 'acp-safe-read',
          toolCall: { toolCallId: 'tc-exec', title: 'Run shell', kind: 'execute', rawInput: { command: 'ls' } },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
    if (text === 'read-env') {
      return send({
        id: 103,
        method: 'session/request_permission',
        params: {
          sessionId: 'acp-safe-read',
          toolCall: { toolCallId: 'tc-env', title: 'Read .env', kind: 'read', locations: [{ path: ${JSON.stringify(envPath)} }] },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
  }
  if ((m.id === 101 || m.id === 102 || m.id === 103) && !m.method) {
    fs.writeFileSync('reply-' + m.id, JSON.stringify(m.result));
    return send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
`;
  const executable = join(f.cwd, 'acp-fixture');
  writeFileSync(executable, script);
  chmodSync(executable, 0o700);
  const events: NativeEventInput[] = [];
  const session = await cursorNativeAdapter.start(
    {
      cwd: f.cwd,
      executable,
      approvalMode: 'ask',
      safeReadRoots: [f.copilotDir],
    },
    (event) => events.push(event),
  );
  try {
    // 1. Safe bootstrap read -> auto-approved with audit event, never approval.requested
    await session.send('safe-bootstrap', 'cmd-1');
    await until(() => events.filter((e) => e.type === 'turn.completed').length === 1);
    assert.equal(
      events.some((e) => e.type === 'approval.requested'),
      false,
      'safe bootstrap read must not emit approval.requested',
    );
    const autoGrant = events.find((e) => e.type === 'approval.resolved');
    assert.ok(autoGrant, 'safe bootstrap read must emit journaled approval.resolved');
    assert.equal(autoGrant.data?.decision, 'approve');
    assert.equal(autoGrant.data?.automatic, true);
    assert.equal(autoGrant.data?.approvalMode, 'ask');
    assert.equal(autoGrant.data?.reason, SAFE_READ_ALLOWLIST_REASON);
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, 'reply-101'), 'utf8')), {
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });

    // 2. Shell execute -> still emits approval.requested
    await session.send('run-shell', 'cmd-2');
    await until(() =>
      events.some((e) => e.type === 'approval.requested' && e.commandId === 'cmd-2'),
    );
    const execReq = events.find((e) => e.type === 'approval.requested' && e.commandId === 'cmd-2')!;
    await session.respond(execReq.nativeId!, { decision: 'deny' });
    await until(() => events.filter((e) => e.type === 'turn.completed').length === 2);

    // 3. Reading .env -> still emits approval.requested
    await session.send('read-env', 'cmd-3');
    await until(() =>
      events.some((e) => e.type === 'approval.requested' && e.commandId === 'cmd-3'),
    );
    const envReq = events.find((e) => e.type === 'approval.requested' && e.commandId === 'cmd-3')!;
    await session.respond(envReq.nativeId!, { decision: 'deny' });
    await until(() => events.filter((e) => e.type === 'turn.completed').length === 3);
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('Claude adapter in ask mode auto-approves safe bootstrap Read with audit event and asks for .env and Bash', async () => {
  const f = createFixtureWorkspace();
  const soulPath = join(f.copilotDir, 'SOUL.md');
  const envPath = join(f.cwd, '.env');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let sid = 'claude-safe-read';
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--session-id' && process.argv[i + 1]) sid = process.argv[i + 1];
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    return send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } });
  }
  if (m.type === 'control_request' && m.request?.subtype === 'set_permission_mode') {
    return send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  }
  if (m.type === 'user') {
    const text = m.message?.content;
    if (text === 'safe-bootstrap') {
      return send({
        type: 'control_request',
        request_id: 'req-soul',
        request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tu-1', input: { file_path: ${JSON.stringify(soulPath)} } },
      });
    }
    if (text === 'read-env') {
      return send({
        type: 'control_request',
        request_id: 'req-env',
        request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tu-2', input: { file_path: ${JSON.stringify(envPath)} } },
      });
    }
  }
  if (m.type === 'control_response' && (m.response?.request_id === 'req-soul' || m.response?.request_id === 'req-env')) {
    fs.writeFileSync('claude-' + m.response.request_id, JSON.stringify(m.response));
    return send({ type: 'result', subtype: 'success', session_id: sid, is_error: false });
  }
});
`;
  const executable = join(f.cwd, 'claude-fixture');
  writeFileSync(executable, script);
  chmodSync(executable, 0o700);
  const events: NativeEventInput[] = [];
  const session = await claudeNativeAdapter.start(
    {
      cwd: f.cwd,
      executable,
      approvalMode: 'ask',
      safeReadRoots: [f.copilotDir],
    },
    (event) => events.push(event),
  );
  try {
    await session.send('safe-bootstrap', 'c1');
    await until(() => events.filter((e) => e.type === 'turn.completed').length === 1);
    assert.equal(
      events.some((e) => e.type === 'approval.requested'),
      false,
    );
    const autoGrant = events.find((e) => e.type === 'approval.resolved');
    assert.ok(autoGrant);
    assert.equal(autoGrant.data?.reason, SAFE_READ_ALLOWLIST_REASON);
    assert.equal(autoGrant.data?.automatic, true);
    assert.equal(
      JSON.parse(readFileSync(join(f.cwd, 'claude-req-soul'), 'utf8')).response.behavior,
      'allow',
    );

    await session.send('read-env', 'c2');
    await until(() => events.some((e) => e.type === 'approval.requested' && e.commandId === 'c2'));
    const envReq = events.find((e) => e.type === 'approval.requested' && e.commandId === 'c2')!;
    await session.respond(envReq.nativeId!, { decision: 'deny' });
    await until(() => events.filter((e) => e.type === 'turn.completed').length === 2);
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('IPC decodeRequest preserves valid safeReadRoots on ensure and rejects invalid paths', () => {
  const decoded = decodeRequest({
    method: 'ensure',
    owner: 'owner-1',
    params: {
      sessionId: '11111111-1111-4111-8111-111111111111',
      runner: 'cursor',
      cwd: '/tmp/workspace',
      approvalMode: 'ask',
      safeReadRoots: ['/tmp/copilot-runtime'],
    },
  });
  assert.equal(decoded.method, 'ensure');
  assert.deepEqual(decoded.params.safeReadRoots, ['/tmp/copilot-runtime']);

  assert.throws(
    () =>
      decodeRequest({
        method: 'ensure',
        owner: 'owner-1',
        params: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          runner: 'cursor',
          cwd: '/tmp/workspace',
          safeReadRoots: ['relative/path'],
        },
      }),
    /Invalid IPC safeReadRoots/,
  );
});
