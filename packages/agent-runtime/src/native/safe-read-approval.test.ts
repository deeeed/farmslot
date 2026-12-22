import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
import { buildDrainRehydrateLaunch } from './host-drain-rehydrate.js';
import { decodeRequest } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import {
  isSafeReadOnlyToolPermission,
  resolveAcpAutoApprovalEvent,
  resolveClaudeCanUseToolEvent,
  SAFE_READ_ALLOWLIST_REASON,
} from './safe-read-approval.js';
import type { NativeEventInput } from './types.js';

function createFixtureWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-safe-read-'));
  const cwd = join(root, 'workspace');
  const copilotDir = join(root, 'copilot-runtime');
  const outsideDir = join(root, 'outside');
  const siblingPrefixDir = join(root, 'workspace-evil');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(join(cwd, '.docker'), { recursive: true });
  mkdirSync(join(cwd, '.kube'), { recursive: true });
  mkdirSync(join(cwd, '.ssh'), { recursive: true });
  mkdirSync(join(cwd, '.gnupg'), { recursive: true });
  mkdirSync(join(cwd, '.aws'), { recursive: true });
  mkdirSync(join(cwd, 'key-rotation'), { recursive: true });
  mkdirSync(join(cwd, 'config'), { recursive: true });
  mkdirSync(copilotDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(siblingPrefixDir, { recursive: true });
  writeFileSync(join(cwd, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(cwd, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n');
  writeFileSync(join(cwd, '.netrc'), 'machine example password secret\n');
  writeFileSync(join(cwd, '.pypirc'), 'password=secret\n');
  writeFileSync(join(cwd, '.pgpass'), 'localhost:5432:*:user:pass\n');
  writeFileSync(join(cwd, '.docker', 'config.json'), '{}\n');
  writeFileSync(join(cwd, '.kube', 'config'), 'clusters: []\n');
  writeFileSync(join(cwd, '.env'), 'SECRET=1\n');
  writeFileSync(join(cwd, '.env.local'), 'LOCAL=1\n');
  writeFileSync(join(cwd, '.credentials.json'), '{"a":1}\n');
  writeFileSync(join(cwd, 'config', 'app-secret.json'), '{}\n');
  writeFileSync(join(cwd, 'auth-token.txt'), 'tok\n');
  writeFileSync(join(cwd, 'id_rsa'), 'key\n');
  writeFileSync(join(cwd, 'id_ed25519.pub'), 'pub\n');
  writeFileSync(join(cwd, 'server.pem'), 'pem\n');
  writeFileSync(join(cwd, 'tls.key'), 'key\n');
  writeFileSync(join(cwd, 'keystore.p12'), 'p12\n');
  writeFileSync(join(cwd, 'cert.pfx'), 'pfx\n');
  writeFileSync(join(cwd, '.ssh', 'config'), 'Host *\n');
  writeFileSync(join(cwd, '.gnupg', 'pubring.kbx'), 'kbx\n');
  writeFileSync(join(cwd, '.aws', 'config'), '[default]\n');
  writeFileSync(join(cwd, 'key-rotation', 'npm.json'), '{}\n');
  writeFileSync(join(copilotDir, 'SOUL.md'), '# Soul\n');
  writeFileSync(join(copilotDir, 'MEMORY.md'), '# Memory\n');
  writeFileSync(join(copilotDir, 'bootstrap.md'), '# Bootstrap\n');
  writeFileSync(join(copilotDir, '.env.production'), 'PROD=1\n');
  writeFileSync(join(outsideDir, 'notes.txt'), 'private\n');
  writeFileSync(join(siblingPrefixDir, 'trap.txt'), 'trap\n');
  symlinkSync(join(outsideDir, 'notes.txt'), join(cwd, 'escape-link.txt'));
  symlinkSync(join(cwd, '.env'), join(cwd, 'harmless-link.txt'));
  symlinkSync(join(cwd, '.npmrc'), join(cwd, 'npmrc-link.txt'));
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

test('isSafeReadOnlyToolPermission allows single-file reads inside cwd/safeReadRoots and blocks .npmrc, secrets, escapes, and directory searches', () => {
  const f = createFixtureWorkspace();
  try {
    // Allowed: single-file ACP read and Read/view_file inside cwd and Co-Pilot bootstrap dir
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
        locations: [{ path: join(f.copilotDir, 'bootstrap.md') }],
      }),
      true,
    );
    for (const toolName of ['Read', 'view_file']) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          toolName,
          toolInput: { file_path: join(f.copilotDir, 'SOUL.md') },
        }),
        true,
        `${toolName} should be allowed for SOUL.md`,
      );
    }

    // Refused: directory searches (Grep, Glob, LS, ACP search) and directory targets
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        safeReadRoots: [f.copilotDir],
        acpKind: 'search',
        toolInput: { path: f.copilotDir },
      }),
      false,
      'ACP search must stay interactive',
    );
    for (const toolName of [
      'Glob',
      'Grep',
      'LS',
      'list_dir',
      'find_by_name',
      'Bash',
      'Edit',
      'Write',
      'WebFetch',
      'UnknownTool',
    ]) {
      assert.equal(
        isSafeReadOnlyToolPermission({
          cwd: f.cwd,
          safeReadRoots: [f.copilotDir],
          toolName,
          toolInput: { file_path: join(f.cwd, 'src', 'index.ts') },
        }),
        false,
        `Tool ${toolName} must stay interactive`,
      );
    }
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        safeReadRoots: [f.copilotDir],
        acpKind: 'read',
        toolInput: { path: f.copilotDir },
      }),
      false,
      'Reading a directory path must stay interactive',
    );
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
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: f.cwd,
        toolName: 'Read',
        toolInput: { path: 'src/index.ts', command: 'cat src/index.ts' },
      }),
      false,
    );
    assert.equal(
      isSafeReadOnlyToolPermission({ cwd: f.cwd, acpKind: 'read', toolInput: {} }),
      false,
    );

    // Refused: outside roots, traversal, prefix collision, symlink escapes, dangling symlinks
    const escapedPaths = [
      join(f.outsideDir, 'notes.txt'),
      join(f.cwd, '..', 'outside', 'notes.txt'),
      join(f.siblingPrefixDir, 'trap.txt'),
      join(f.cwd, 'escape-link.txt'),
      join(f.cwd, 'harmless-link.txt'),
      join(f.cwd, 'npmrc-link.txt'),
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

    // Refused: .npmrc and all external-file-denylist credential patterns even inside roots
    const secretPaths = [
      join(f.cwd, '.npmrc'),
      join(f.cwd, '.netrc'),
      join(f.cwd, '.pypirc'),
      join(f.cwd, '.pgpass'),
      join(f.cwd, '.docker', 'config.json'),
      join(f.cwd, '.kube', 'config'),
      join(f.cwd, '.env'),
      join(f.cwd, '.env.local'),
      join(f.cwd, 'config', 'app-secret.json'),
      join(f.cwd, '.credentials.json'),
      join(f.cwd, 'auth-token.txt'),
      join(f.cwd, 'id_rsa'),
      join(f.cwd, 'id_ed25519.pub'),
      join(f.cwd, 'server.pem'),
      join(f.cwd, 'tls.key'),
      join(f.cwd, 'keystore.p12'),
      join(f.cwd, 'cert.pfx'),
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

function buildAcpFixtureScript(paths: {
  bootstrapPath: string;
  npmrcPath: string;
  cwd: string;
}): string {
  return `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('fixture 1.0.0'); process.exit(0); }
const fs = require('node:fs');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let sid = 'acp-safe-read';
let promptId;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'cursor_login' }] } });
  if (m.method === 'authenticate') return send({ id: m.id, result: {} });
  if (m.method === 'session/new' || m.method === 'session/load') {
    if (m.method === 'session/load' && m.params?.sessionId) sid = m.params.sessionId;
    return send({ id: m.id, result: { ...(m.method === 'session/new' ? { sessionId: sid } : {}), modes: { availableModes: [{ id: 'agent' }] } } });
  }
  if (m.method === 'session/set_mode') return send({ id: m.id, result: {} });
  if (m.method === 'session/prompt') {
    promptId = m.id;
    const text = m.params.prompt[0].text;
    if (text === 'safe-bootstrap') {
      return send({
        id: 101,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-bootstrap', title: 'Read bootstrap.md', kind: 'read', locations: [{ path: ${JSON.stringify(paths.bootstrapPath)} }] },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
    if (text === 'run-shell') {
      return send({
        id: 102,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-exec', title: 'Run shell', kind: 'execute', rawInput: { command: 'ls' } },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
    if (text === 'read-npmrc') {
      return send({
        id: 103,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-npmrc', title: 'Read .npmrc', kind: 'read', locations: [{ path: ${JSON.stringify(paths.npmrcPath)} }] },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
    if (text === 'dir-search') {
      return send({
        id: 104,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-search', title: 'Search workspace', kind: 'search', locations: [{ path: ${JSON.stringify(paths.cwd)} }] },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' }],
        },
      });
    }
  }
  if ((m.id >= 101 && m.id <= 104) && !m.method) {
    fs.writeFileSync('reply-' + m.id, JSON.stringify(m.result));
    return send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
`;
}

test('ACP adapter in ask mode auto-approves safe bootstrap read and still asks for .npmrc, directory search, and execute', async () => {
  const f = createFixtureWorkspace();
  const executable = join(f.cwd, 'acp-fixture');
  writeFileSync(
    executable,
    buildAcpFixtureScript({
      bootstrapPath: join(f.copilotDir, 'bootstrap.md'),
      npmrcPath: join(f.cwd, '.npmrc'),
      cwd: f.cwd,
    }),
  );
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
    await session.send('safe-bootstrap', 'cmd-1');
    await until(() => events.filter((e) => e.type === 'turn.completed').length === 1);
    assert.equal(
      events.some((e) => e.type === 'approval.requested'),
      false,
    );
    const autoGrant = events.find((e) => e.type === 'approval.resolved');
    assert.ok(autoGrant);
    assert.equal(autoGrant.data?.decision, 'approve');
    assert.equal(autoGrant.data?.automatic, true);
    assert.equal(autoGrant.data?.approvalMode, 'ask');
    assert.equal(autoGrant.data?.reason, SAFE_READ_ALLOWLIST_REASON);
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, 'reply-101'), 'utf8')), {
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });

    for (const [idx, prompt] of (['run-shell', 'read-npmrc', 'dir-search'] as const).entries()) {
      const cmdId = `cmd-${idx + 2}`;
      await session.send(prompt, cmdId);
      await until(() =>
        events.some((e) => e.type === 'approval.requested' && e.commandId === cmdId),
      );
      const req = events.find((e) => e.type === 'approval.requested' && e.commandId === cmdId)!;
      await session.respond(req.nativeId!, { decision: 'deny' });
      await until(() => events.filter((e) => e.type === 'turn.completed').length === idx + 2);
    }
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('Claude adapter in ask mode auto-approves safe bootstrap Read and still asks for .npmrc and Grep', async () => {
  const f = createFixtureWorkspace();
  const soulPath = join(f.copilotDir, 'SOUL.md');
  const npmrcPath = join(f.cwd, '.npmrc');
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
    if (text === 'read-npmrc') {
      return send({
        type: 'control_request',
        request_id: 'req-npmrc',
        request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tu-2', input: { file_path: ${JSON.stringify(npmrcPath)} } },
      });
    }
    if (text === 'grep-dir') {
      return send({
        type: 'control_request',
        request_id: 'req-grep',
        request: { subtype: 'can_use_tool', tool_name: 'Grep', tool_use_id: 'tu-3', input: { path: ${JSON.stringify(f.cwd)}, pattern: 'authToken' } },
      });
    }
  }
  if (m.type === 'control_response' && ['req-soul', 'req-npmrc', 'req-grep'].includes(m.response?.request_id)) {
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
    assert.equal(
      JSON.parse(readFileSync(join(f.cwd, 'claude-req-soul'), 'utf8')).response.behavior,
      'allow',
    );

    for (const [idx, prompt] of (['read-npmrc', 'grep-dir'] as const).entries()) {
      const cmdId = `c${idx + 2}`;
      await session.send(prompt, cmdId);
      await until(() =>
        events.some((e) => e.type === 'approval.requested' && e.commandId === cmdId),
      );
      const req = events.find((e) => e.type === 'approval.requested' && e.commandId === cmdId)!;
      await session.respond(req.nativeId!, { decision: 'deny' });
      await until(() => events.filter((e) => e.type === 'turn.completed').length === idx + 2);
    }
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('NativeSessionManager persists safeReadRoots across stop, host restart, and drain-rehydrate resume', async () => {
  const f = createFixtureWorkspace();
  const stateDir = join(f.root, 'native-state');
  const executable = join(f.cwd, 'acp-resume-fixture');
  writeFileSync(
    executable,
    buildAcpFixtureScript({
      bootstrapPath: join(f.copilotDir, 'bootstrap.md'),
      npmrcPath: join(f.cwd, '.npmrc'),
      cwd: f.cwd,
    }),
  );
  chmodSync(executable, 0o700);

  const sessionId = randomUUID();
  const manager1 = new NativeSessionManager(stateDir);
  let manager2: NativeSessionManager | undefined;
  try {
    const initial = await manager1.ensure(
      'owner-1',
      {
        sessionId,
        runner: 'cursor',
        cwd: f.cwd,
        approvalMode: 'ask',
        safeReadRoots: [f.copilotDir],
      },
      undefined,
      undefined,
      executable,
    );
    assert.deepEqual(initial.safeReadRoots, [f.copilotDir]);
    await manager1.send('owner-1', sessionId, 'cmd-initial', 'safe-bootstrap');
    await until(() =>
      manager1.read('owner-1', sessionId).events.some((e) => e.type === 'turn.completed'),
    );
    await manager1.close('owner-1', sessionId);

    // Simulate a full native host restart and drain-rehydrate resume from persisted journal.
    manager2 = new NativeSessionManager(stateDir);
    const replayed = manager2.inspect('owner-1', sessionId);
    assert.deepEqual(replayed.safeReadRoots, [f.copilotDir]);

    const { params, requester, executable: rehydrateExec } = buildDrainRehydrateLaunch(replayed);
    const resumed = await manager2.create('owner-1', params, undefined, requester, rehydrateExec);
    assert.deepEqual(resumed.safeReadRoots, [f.copilotDir]);

    const beforeCount = manager2
      .read('owner-1', resumed.id)
      .events.filter((e) => e.type === 'turn.completed').length;
    await manager2.send('owner-1', resumed.id, 'cmd-resumed-bootstrap', 'safe-bootstrap');
    await until(
      () =>
        manager2!.read('owner-1', resumed.id).events.filter((e) => e.type === 'turn.completed')
          .length > beforeCount,
    );
    const afterResume = manager2.read('owner-1', resumed.id);
    assert.equal(
      afterResume.events.some(
        (e) => e.commandId === 'cmd-resumed-bootstrap' && e.type === 'approval.requested',
      ),
      false,
      'Resumed session must still auto-approve safe bootstrap reads',
    );
    assert.equal(
      afterResume.events.some(
        (e) =>
          e.commandId === 'cmd-resumed-bootstrap' &&
          e.type === 'approval.resolved' &&
          e.data?.reason === SAFE_READ_ALLOWLIST_REASON,
      ),
      true,
    );

    // And .npmrc still prompts on the resumed session!
    await manager2.send('owner-1', resumed.id, 'cmd-resumed-npmrc', 'read-npmrc');
    await until(() => manager2!.read('owner-1', resumed.id).pendingRequests.length > 0);
    const npmrcReq = manager2.read('owner-1', resumed.id).pendingRequests[0]!;
    await manager2.respond('owner-1', resumed.id, npmrcReq.request!.id, { decision: 'deny' });
    await manager2.close('owner-1', resumed.id);
  } finally {
    await manager1.close('owner-1', sessionId).catch(() => undefined);
    if (manager2) await manager2.close('owner-1', sessionId).catch(() => undefined);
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

test('cwd=$HOME blocks .farmslot* credential files, trusted safeReadRoots allows only non-secret files inside it, and multi-file targets stay interactive', () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'farmslot-home-denylist-'));
  try {
    const farmDefault = join(tempHome, '.farmslot');
    const farmDev = join(tempHome, '.farmslot-dev');
    const farmDevSecrets = join(farmDev, 'secrets');
    const copilotRuntime = join(farmDev, 'copilot-runtime');
    mkdirSync(farmDefault, { recursive: true });
    mkdirSync(farmDevSecrets, { recursive: true });
    mkdirSync(copilotRuntime, { recursive: true });
    writeFileSync(join(tempHome, 'notes.md'), '# Notes\n');
    writeFileSync(join(tempHome, 'second.md'), '# Second\n');
    writeFileSync(join(farmDefault, 'gateway-profiles.json'), '{"token":"secret"}\n');
    writeFileSync(join(farmDev, 'gateway-profiles.json'), '{"token":"dev-secret"}\n');
    writeFileSync(join(farmDevSecrets, 'token'), 'secret-token\n');
    writeFileSync(join(copilotRuntime, 'bootstrap.md'), '# Bootstrap\n');
    writeFileSync(join(copilotRuntime, '.env'), 'API_KEY=secret\n');
    writeFileSync(join(copilotRuntime, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n');
    symlinkSync(join(farmDev, 'gateway-profiles.json'), join(copilotRuntime, 'profiles-link.md'));

    // (a) cwd=$HOME allows ordinary files in $HOME but refuses .farmslot*/gateway-profiles.json and secrets
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        toolName: 'Read',
        toolInput: { file_path: join(tempHome, 'notes.md') },
      }),
      true,
      'ordinary file in $HOME should be allowed',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        toolName: 'Read',
        toolInput: { file_path: join(farmDefault, 'gateway-profiles.json') },
      }),
      false,
      'cwd=$HOME must refuse .farmslot/gateway-profiles.json',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        toolName: 'Read',
        toolInput: { file_path: join(farmDevSecrets, 'token') },
      }),
      false,
      'cwd=$HOME must refuse .farmslot-dev/secrets/token',
    );

    // (b) explicit safeReadRoots pointing at .farmslot-dev/copilot-runtime allows bootstrap.md
    //     while still refusing .farmslot-dev/gateway-profiles.json outside it and .env/.npmrc inside it
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        safeReadRoots: [copilotRuntime],
        toolName: 'Read',
        toolInput: { file_path: join(copilotRuntime, 'bootstrap.md') },
      }),
      true,
      'trusted safeReadRoots must allow bootstrap.md inside .farmslot-dev/copilot-runtime',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        safeReadRoots: [copilotRuntime],
        toolName: 'Read',
        toolInput: { file_path: join(farmDev, 'gateway-profiles.json') },
      }),
      false,
      'must still refuse .farmslot-dev/gateway-profiles.json outside safeReadRoots',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        safeReadRoots: [copilotRuntime],
        toolName: 'Read',
        toolInput: { file_path: join(copilotRuntime, '.env') },
      }),
      false,
      'must still refuse .env inside trusted safeReadRoots',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        safeReadRoots: [copilotRuntime],
        toolName: 'Read',
        toolInput: { file_path: join(copilotRuntime, '.npmrc') },
      }),
      false,
      'must still refuse .npmrc inside trusted safeReadRoots',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        safeReadRoots: [copilotRuntime],
        toolName: 'Read',
        toolInput: { file_path: join(copilotRuntime, 'profiles-link.md') },
      }),
      false,
      'must refuse symlink inside trusted safeReadRoots escaping to gateway-profiles.json',
    );

    // (c) strictly single distinct file target: multi-file requests stay interactive
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        acpKind: 'read',
        toolInput: { paths: [join(tempHome, 'notes.md'), join(tempHome, 'second.md')] },
      }),
      false,
      'multi-file paths array must prompt ask',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        acpKind: 'read',
        locations: [{ path: join(tempHome, 'notes.md') }, { path: join(tempHome, 'second.md') }],
      }),
      false,
      'multi-file locations list must prompt ask',
    );
    assert.equal(
      isSafeReadOnlyToolPermission({
        cwd: tempHome,
        homeDir: tempHome,
        acpKind: 'read',
        toolInput: { path: 'notes.md' },
        locations: [{ path: join(tempHome, 'notes.md') }],
      }),
      true,
      'duplicate references to the exact same single file stay allowed',
    );
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('resolveClaudeCanUseToolEvent auto-approves autonomous workers and sandboxed reviewers while preserving ask and sandboxed producer boundaries', () => {
  const bashInput = { command: 'echo ${(P)v}' };
  const evidence = {
    toolName: 'Bash',
    input: bashInput,
    toolUseId: 'tu-safety-1',
    decisionReasonType: 'safetyCheck',
    decisionReason: 'zsh parameter expansion requires confirmation',
  };

  // 1. Autonomous worker (dangerous tier, no interactive approvalMode) -> auto-approve with worker-launch policy
  const dangerousWorker = resolveClaudeCanUseToolEvent(
    undefined,
    { cwd: '/tmp/workspace', executable: 'claude', safetyTier: 'dangerous' },
    'req-dangerous',
    'Bash',
    bashInput,
    evidence,
  );
  assert.equal(dangerousWorker.auto, true);
  assert.equal(dangerousWorker.event.type, 'approval.resolved');
  assert.equal(dangerousWorker.event.data?.decision, 'approve');
  assert.equal(dangerousWorker.event.data?.automatic, true);
  assert.equal(dangerousWorker.event.data?.policy, 'worker-launch');
  assert.equal(dangerousWorker.event.data?.approvalMode, undefined);

  // 1b. Standalone bypass keeps approvalMode: 'bypass' without worker-launch policy
  const standaloneBypass = resolveClaudeCanUseToolEvent(
    'bypass',
    { cwd: '/tmp/workspace', executable: 'claude', approvalMode: 'bypass' },
    'req-bypass',
    'Bash',
    bashInput,
    evidence,
  );
  assert.equal(standaloneBypass.auto, true);
  assert.equal(standaloneBypass.event.type, 'approval.resolved');
  assert.equal(standaloneBypass.event.data?.approvalMode, 'bypass');
  assert.equal(standaloneBypass.event.data?.policy, undefined);

  // 2. Sandboxed reviewer (approvalPolicy: 'never', no interactive approvalMode) -> auto-approve with worker-launch policy
  const sandboxedReviewer = resolveClaudeCanUseToolEvent(
    undefined,
    {
      cwd: '/tmp/workspace',
      executable: 'claude',
      safetyTier: 'sandboxed',
      approvalPolicy: 'never',
    },
    'req-reviewer',
    'Bash',
    bashInput,
    evidence,
  );
  assert.equal(sandboxedReviewer.auto, true);
  assert.equal(sandboxedReviewer.event.type, 'approval.resolved');
  assert.equal(sandboxedReviewer.event.data?.decision, 'approve');
  assert.equal(sandboxedReviewer.event.data?.policy, 'worker-launch');
  assert.equal(sandboxedReviewer.event.data?.approvalMode, undefined);

  // 3. Sandboxed producer (no approvalPolicy, no review sandbox) -> still asks
  const sandboxedProducer = resolveClaudeCanUseToolEvent(
    undefined,
    { cwd: '/tmp/workspace', executable: 'claude', safetyTier: 'sandboxed' },
    'req-producer',
    'Bash',
    bashInput,
    evidence,
  );
  assert.equal(sandboxedProducer.auto, false);
  assert.equal(sandboxedProducer.event.type, 'approval.requested');

  // 3b. Blind-capsule sandboxed producer (runnerHome set, sandboxed tier) -> still asks
  const blindSandboxedProducer = resolveClaudeCanUseToolEvent(
    undefined,
    {
      cwd: '/tmp/workspace',
      executable: 'claude',
      safetyTier: 'sandboxed',
      processSandbox: { executable: 'sandbox-exec', args: [], runnerHome: '/tmp/capsule-home' },
    },
    'req-blind-producer',
    'Bash',
    bashInput,
    evidence,
  );
  assert.equal(blindSandboxedProducer.auto, false);
  assert.equal(blindSandboxedProducer.event.type, 'approval.requested');

  // 4. Interactive session (approvalMode: 'ask', even with dangerous safetyTier) -> still asks
  const interactiveAsk = resolveClaudeCanUseToolEvent(
    'ask',
    { cwd: '/tmp/workspace', executable: 'claude', approvalMode: 'ask', safetyTier: 'dangerous' },
    'req-ask',
    'Bash',
    bashInput,
    evidence,
  );
  assert.equal(interactiveAsk.auto, false);
  assert.equal(interactiveAsk.event.type, 'approval.requested');
});

test('Claude adapter auto-approves Bash safetyCheck for autonomous workers and sandboxed reviewers while keeping AskUserQuestion, sandboxed producers, and ask mode interactive', async () => {
  const f = createFixtureWorkspace();
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let sid = 'claude-worker-bypass';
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
    if (text === 'run-bash-safety') {
      return send({
        type: 'control_request',
        request_id: 'req-bash-' + sid,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_use_id: 'tu-bash',
          decision_reason_type: 'safetyCheck',
          decision_reason: 'zsh parameter expansion requires confirmation',
          input: { command: 'echo \${(P)v}' },
        },
      });
    }
    if (text === 'ask-user') {
      return send({
        type: 'control_request',
        request_id: 'req-q-' + sid,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'tu-q',
          input: {
            questions: [
              { question: 'Continue?', header: 'Next', options: [{ label: 'Yes', description: 'Go' }] },
            ],
          },
        },
      });
    }
  }
  if (m.type === 'control_response' && String(m.response?.request_id || '').startsWith('req-')) {
    fs.writeFileSync('reply-' + m.response.request_id + '.json', JSON.stringify(m.response));
    return send({ type: 'result', subtype: 'success', session_id: sid, is_error: false });
  }
});
`;
  const executable = join(f.cwd, 'claude-worker-bypass-fixture');
  writeFileSync(executable, script);
  chmodSync(executable, 0o700);

  try {
    // 1. Autonomous worker (dangerous) auto-approves Bash safetyCheck, keeps AskUserQuestion interactive
    const workerEvents: NativeEventInput[] = [];
    const worker = await claudeNativeAdapter.start(
      { cwd: f.cwd, executable, safetyTier: 'dangerous' },
      (event) => workerEvents.push(event),
    );
    try {
      await worker.send('run-bash-safety', 'c-bash');
      await until(() => workerEvents.filter((e) => e.type === 'turn.completed').length === 1);
      assert.equal(
        workerEvents.some((e) => e.type === 'approval.requested'),
        false,
        'autonomous dangerous worker must never stall on approval.requested',
      );
      assert.equal(
        workerEvents.some(
          (e) =>
            e.type === 'approval.resolved' &&
            e.data?.decision === 'approve' &&
            e.data?.automatic === true &&
            e.data?.policy === 'worker-launch' &&
            e.data?.approvalMode === undefined,
        ),
        true,
      );
      const reply = JSON.parse(
        readFileSync(join(f.cwd, `reply-req-bash-${worker.nativeSessionId}.json`), 'utf8'),
      );
      assert.equal(reply.response.behavior, 'allow');

      await worker.send('ask-user', 'c-q');
      await until(() => workerEvents.some((e) => e.type === 'question.requested'));
      const q = workerEvents.find((e) => e.type === 'question.requested')!;
      await worker.respond(q.nativeId!, { answers: { 'Continue?': ['Yes'] } });
      await until(() => workerEvents.filter((e) => e.type === 'turn.completed').length === 2);
      const qReply = JSON.parse(
        readFileSync(join(f.cwd, `reply-req-q-${worker.nativeSessionId}.json`), 'utf8'),
      );
      assert.equal(qReply.response.behavior, 'allow');
      assert.equal(qReply.response.updatedInput.answers['Continue?'], 'Yes');
    } finally {
      await worker.close();
    }

    // 2. Sandboxed reviewer (approvalPolicy: 'never') auto-approves Bash safetyCheck
    const reviewerEvents: NativeEventInput[] = [];
    const reviewer = await claudeNativeAdapter.start(
      { cwd: f.cwd, executable, safetyTier: 'sandboxed', approvalPolicy: 'never' },
      (event) => reviewerEvents.push(event),
    );
    try {
      await reviewer.send('run-bash-safety', 'c-rev');
      await until(() => reviewerEvents.filter((e) => e.type === 'turn.completed').length === 1);
      assert.equal(
        reviewerEvents.some((e) => e.type === 'approval.requested'),
        false,
      );
      assert.equal(
        reviewerEvents.some((e) => e.type === 'approval.resolved' && e.data?.automatic === true),
        true,
      );
      const reply = JSON.parse(
        readFileSync(join(f.cwd, `reply-req-bash-${reviewer.nativeSessionId}.json`), 'utf8'),
      );
      assert.equal(reply.response.behavior, 'allow');
    } finally {
      await reviewer.close();
    }

    // 3. Sandboxed producer (no approvalPolicy) still prompts approval.requested
    const producerEvents: NativeEventInput[] = [];
    const producer = await claudeNativeAdapter.start(
      { cwd: f.cwd, executable, safetyTier: 'sandboxed' },
      (event) => producerEvents.push(event),
    );
    try {
      await producer.send('run-bash-safety', 'c-prod');
      await until(() => producerEvents.some((e) => e.type === 'approval.requested'));
      const req = producerEvents.find((e) => e.type === 'approval.requested')!;
      await producer.respond(req.nativeId!, { decision: 'deny' });
      await until(() => producerEvents.filter((e) => e.type === 'turn.completed').length === 1);
    } finally {
      await producer.close();
    }

    // 4. Interactive session (approvalMode: 'ask', even with dangerous tier) still prompts approval.requested
    const interactiveEvents: NativeEventInput[] = [];
    const interactive = await claudeNativeAdapter.start(
      { cwd: f.cwd, executable, approvalMode: 'ask', safetyTier: 'dangerous' },
      (event) => interactiveEvents.push(event),
    );
    try {
      await interactive.send('run-bash-safety', 'c-ask');
      await until(() => interactiveEvents.some((e) => e.type === 'approval.requested'));
      const req = interactiveEvents.find((e) => e.type === 'approval.requested')!;
      await interactive.respond(req.nativeId!, { decision: 'deny' });
      await until(() => interactiveEvents.filter((e) => e.type === 'turn.completed').length === 1);
    } finally {
      await interactive.close();
    }
  } finally {
    f.cleanup();
  }
});

test('resolveAcpAutoApprovalEvent preserves runner permission boundaries when approvalPolicy is not never', () => {
  const req = {
    event: {
      type: 'approval.requested' as const,
      request: { id: '', title: 'Run shell' },
      data: {},
    },
    response: () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }),
  };
  const params = { toolCall: { kind: 'execute', rawInput: { command: 'rm -rf /tmp/x' } } };

  // OpenCode keeps its own interactive rules on full-auto/dangerous unless approvalPolicy is 'never'.
  const dangerousWithoutPolicy = resolveAcpAutoApprovalEvent(
    'session/request_permission',
    1,
    req,
    {},
    'ask',
    { cwd: '/tmp/workspace', executable: 'opencode', safetyTier: 'dangerous' },
    params,
  );
  assert.equal(dangerousWithoutPolicy, undefined);

  const neverPolicyWorker = resolveAcpAutoApprovalEvent(
    'session/request_permission',
    2,
    req,
    {},
    'ask',
    {
      cwd: '/tmp/workspace',
      executable: 'cursor',
      safetyTier: 'sandboxed',
      approvalPolicy: 'never',
    },
    params,
  );
  assert.equal(neverPolicyWorker?.type, 'approval.resolved');
  assert.equal(neverPolicyWorker?.data?.policy, 'worker-launch');

  const interactiveAsk = resolveAcpAutoApprovalEvent(
    'session/request_permission',
    3,
    req,
    {},
    'ask',
    { cwd: '/tmp/workspace', executable: 'cursor', approvalMode: 'ask', safetyTier: 'dangerous' },
    params,
  );
  assert.equal(interactiveAsk, undefined);
});
