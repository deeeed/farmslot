import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Command } from 'commander';
import { WebSocketServer } from 'ws';

import type { DropPushParams } from '@farmslot/protocol';

import {
  nativeSessionClaimFromEnv,
  withNativeSessionClaim,
} from '../native-session-attribution.js';

import { registerChatCommand } from './chat.js';
import { chatSearchParams, renderChatSearch } from './chat-search.js';
import { registerDropCommand } from './clip.js';
import { registerRunCommand } from './run.js';

const SESSION = '11111111-1111-4111-8111-111111111111';

test('the native session claim comes from the injected env and never overrides explicit params', () => {
  assert.equal(nativeSessionClaimFromEnv({}), undefined);
  assert.equal(nativeSessionClaimFromEnv({ FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'mini' }), undefined);
  assert.deepEqual(nativeSessionClaimFromEnv({ FARMSLOT_NATIVE_SESSION_ID: SESSION }), {
    sessionId: SESSION,
    executionNodeId: 'local',
  });
  const env = { FARMSLOT_NATIVE_SESSION_ID: SESSION, FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'mini' };
  const drop: DropPushParams = { text: 'x' };
  assert.deepEqual(withNativeSessionClaim(drop, env), {
    text: 'x',
    nativeSession: { sessionId: SESSION, executionNodeId: 'mini' },
  });
  const explicit = { nativeSession: { sessionId: 'explicit', executionNodeId: 'local' } };
  assert.equal(withNativeSessionClaim(explicit, env), explicit);
  for (const bad of ['abc', '2.5', '-1', ''])
    assert.throws(() => chatSearchParams(['x'], { limit: bad }), /--limit must be a whole number/);
  assert.deepEqual(chatSearchParams(['repo:o/r', 'flaky', 'fix'], { limit: '5', node: 'mini' }), {
    query: 'repo:o/r flaky fix',
    limit: 5,
    executionNodeId: 'mini',
  });
  const text = renderChatSearch({
    hits: [
      {
        sessionId: SESSION,
        executionNodeId: 'local',
        title: 'Lane',
        repo: 'o/r',
        updatedAt: 'now',
        matchReasons: ['title', 'repo'],
      },
    ],
    truncated: true,
    engine: 'fts5',
    elapsedMs: 3.2,
  });
  assert.match(text, /11111111 Lane {2}o\/r/);
  assert.match(text, /title, repo/);
  assert.match(text, /1 hit\(s\) in 3\.2 ms, more matched/);
});

/** Runs the registered commands in this process: a CLI cold start is too slow for one case. */
async function runCli(argv: string[], env: Record<string, string | undefined>): Promise<void> {
  const program = new Command()
    .option('--url <url>')
    .option('--timeout <ms>', 'Timeout in ms', '5000')
    .option('--json')
    .exitOverride();
  registerDropCommand(program);
  registerRunCommand(program);
  registerChatCommand(program);
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const assign = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  };
  try {
    assign(env);
    await program.parseAsync(['node', 'farmslot', ...argv]);
  } finally {
    assign(saved);
  }
  // A failed command reports through its envelope and sets the exit code instead of throwing.
  assert.equal(process.exitCode ?? 0, 0, argv.join(' '));
}

test('drop, run create, and chat search send the env claim and query over a real socket', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const drop = { id: 'd1', kind: 'text', text: 'hi', createdAt: 'now' };
  const payloads: Record<string, unknown> = {
    'drop.push': { drop, clip: drop },
    'drop.delete': { deleted: true, id: 'd1', slug: 'board' },
    'run.create': { run: { id: 'run-1', status: 'queued' } },
    'native.session.search': { hits: [], truncated: false, engine: 'fts5', elapsedMs: 1 },
  };
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const request = JSON.parse(String(data)) as {
        id: string;
        method: string;
        params: Record<string, unknown>;
      };
      if (request.method !== 'auth.connect') calls.push(request);
      const payload = request.method === 'auth.connect' ? {} : (payloads[request.method] ?? {});
      socket.send(JSON.stringify({ type: 'res', id: request.id, ok: true, payload }));
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const home = mkdtempSync(path.join(tmpdir(), 'farmslot-chat-search-'));
  const base = ['--url', `ws://127.0.0.1:${address.port}`, '--json'];
  const outside = {
    FARMSLOT_HOME: home,
    FARMSLOT_NATIVE_SESSION_ID: undefined,
    FARMSLOT_NATIVE_EXECUTION_NODE_ID: undefined,
  };
  const inside = {
    ...outside,
    FARMSLOT_NATIVE_SESSION_ID: SESSION,
    FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'mini',
  };
  try {
    await runCli([...base, 'drop', '--text', 'in', '--label', 'inside'], inside);
    await runCli([...base, 'drop', '--text', 'out', '--label', 'outside'], outside);
    await runCli(
      [...base, 'run', 'create', '--project', 'p', '--flow-type', 'dev', '--ticket', 'T-1'],
      inside,
    );
    await runCli([...base, 'drop', 'rm', 'board'], outside);
    await runCli([...base, 'drop', 'delete', 'd1'], outside);
    await runCli([...base, 'chat', 'search', 'repo:o/r', 'state:active', '--limit', '7'], inside);
    const claim = { sessionId: SESSION, executionNodeId: 'mini' };
    const byLabel = (label: string) =>
      calls.find((call) => call.method === 'drop.push' && call.params.label === label)?.params;
    assert.deepEqual(byLabel('inside')?.nativeSession, claim);
    assert.equal(byLabel('outside')?.nativeSession, undefined, 'standalone CLI sends no claim');
    assert.deepEqual(
      calls.filter((call) => call.method === 'drop.delete').map((call) => call.params),
      [{ idOrSlug: 'board' }, { idOrSlug: 'd1' }],
    );
    assert.equal(calls.filter((call) => call.method === 'drop.push').length, 2);
    // Push options with `rm`, before or after it, never delete.
    for (const mixed of [
      ['drop', '--text', 'abc', 'rm', 'board'],
      ['drop', 'rm', 'board', '--text', 'abc'],
    ]) {
      await assert.rejects(runCli([...base, ...mixed], outside), /drop/);
      process.exitCode = undefined;
    }
    assert.equal(calls.filter((call) => call.method === 'drop.delete').length, 2);
    payloads['drop.delete'] = { deleted: false };
    await assert.rejects(runCli([...base, 'drop', 'rm', 'gone'], outside), /drop rm gone/);
    process.exitCode = undefined;
    const create = calls.find((call) => call.method === 'run.create')?.params;
    assert.deepEqual(create?.nativeSession, claim);
    assert.deepEqual(calls.find((call) => call.method === 'native.session.search')?.params, {
      query: 'repo:o/r state:active',
      limit: 7,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    server.close();
  }
});
