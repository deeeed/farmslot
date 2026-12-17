import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { setup, until } from './durability.test-support.js';
import type { HostIdentity } from './ipc.js';
import { collectBoundedUtf8, requestHost } from './ipc-transport.js';
import { NativeSessionManager } from './manager.js';
import { routeNativeSession } from './service.js';

const SESSIONS = 150;
/**
 * Ticket budget: list p95 under 2 s. Strict loop-block and decode timings belong to the
 * controlled benchmark; a shared test run cannot tell a scheduler pause from a blocked loop.
 */
const LIST_P95_BUDGET_MS = 2000;
/** Keeps the default test under 5 s: the sampled lists share one budget, not one each. */
const LIST_SAMPLES_BUDGET_MS = 2000;

/** A real Claude session advertises ~170 skills; the catalog dominated each list row. */
const catalog = Array.from({ length: 170 }, (_, i) => ({
  name: `skill-${i}`,
  source: 'skill' as const,
  description: `Fixture skill ${i}: ${'a representative long skill description. '.repeat(3)}`,
}));

/** A full session row as the host stores it: catalog and instruction metadata included. */
function fixtureInfo(root: string, settled: boolean, workerManaged: boolean): NativeSessionInfo {
  return {
    id: randomUUID(),
    generation: randomUUID(),
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: randomUUID(),
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner',
    cwd: root,
    executable: '/usr/bin/true',
    version: 'fixture 1',
    mode: 'default',
    accountMode: 'native',
    ...(workerManaged ? { workerManaged: true, workerLeaseId: randomUUID() } : {}),
    state: settled ? 'closed' : 'idle',
    instructions: { sources: ['AGENTS.md'] },
    availableCommands: catalog,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...(settled ? { processStopped: true, processStopReason: 'process-exit' as const } : {}),
  };
}

function seed(root: string): void {
  for (let i = 0; i < SESSIONS; i += 1) {
    const info = fixtureInfo(root, i % 25 !== 0, i % 6 !== 0);
    writeFileSync(join(root, `${info.id}.journal`), `${JSON.stringify({ info, context: {} })}\n`, {
      mode: 0o600,
    });
  }
}

/** Serves one fixed reply per connection in small writes, as a busy host socket delivers it. */
function replyServer(socket: string, reply: () => string, chunkBytes: number): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    connection.resume();
    connection.on('end', () => {
      const bytes = Buffer.from(reply());
      const write = (offset: number) => {
        if (offset >= bytes.length) return connection.end();
        connection.write(bytes.subarray(offset, offset + chunkBytes), () =>
          write(offset + chunkBytes),
        );
      };
      write(0);
    });
  });
  return new Promise((resolve) => server.listen(socket, () => resolve(server)));
}

/**
 * At the budget, stop accepting and drop every connection, open or accepted afterwards, so a
 * missing reply fails the test now instead of holding the socket until the transport's 45 s
 * idle timeout.
 */
function cutOffAfter(server: Server, budgetMs: number) {
  let expired = false;
  const open = new Set<Socket>();
  server.on('connection', (connection: Socket) => {
    if (expired) return void connection.destroy();
    open.add(connection);
    connection.on('close', () => open.delete(connection));
  });
  const fire = () => {
    expired = true;
    server.close();
    open.forEach((connection) => connection.destroy());
  };
  const timer = setTimeout(fire, budgetMs);
  return { fire, cancel: () => clearTimeout(timer) };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

test(
  'native session list over 150 sessions returns summary rows within the latency budget',
  { timeout: 5000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-list-'));
    let server: Server | undefined;
    let cutoff: ReturnType<typeof cutOffAfter> | undefined;
    try {
      seed(root);
      const manager = new NativeSessionManager(root);
      const host: HostIdentity = { pid: process.pid, token: 'fixture', socket: join(root, 's') };
      server = await replyServer(
        host.socket,
        () => JSON.stringify({ value: manager.list('owner') }),
        16 * 1024,
      );
      cutoff = cutOffAfter(server, LIST_SAMPLES_BUDGET_MS);
      const durations: number[] = [];
      let rows: NativeSessionInfo[] = [];
      const sampling = performance.now();
      while (durations.length < 20 && performance.now() - sampling < LIST_SAMPLES_BUDGET_MS) {
        const started = performance.now();
        rows = await requestHost<NativeSessionInfo[]>(host, { method: 'list', owner: 'owner' });
        durations.push(performance.now() - started);
      }
      const sampled = performance.now() - sampling;
      // Checked after the loop too, so one stalled final reply cannot pass unmeasured.
      assert.ok(sampled < LIST_SAMPLES_BUDGET_MS, `20 lists took ${Math.round(sampled)} ms`);
      assert.equal(durations.length, 20, `only ${durations.length} lists within the budget`);
      assert.equal(rows.length, SESSIONS);
      assert.ok(rows.every((row) => !('availableCommands' in row) && !('instructions' in row)));
      assert.ok(percentile(durations, 95) < LIST_P95_BUDGET_MS, `p95 ${percentile(durations, 95)}`);
      // Settled sessions are computed once; a later list reuses their rows.
      const settled = manager
        .list('owner')
        .filter((row) => row.state === 'closed' && row.processStopped === true);
      const again = new Map(manager.list('owner').map((row) => [row.id, row]));
      assert.ok(settled.length > 0 && settled.every((row) => again.get(row.id) === row));
    } finally {
      cutoff?.cancel();
      server?.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('host replies of several megabytes decode once and intact across split UTF-8 characters', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-reply-'));
  let server: Server | undefined;
  try {
    const value = Array.from({ length: 7000 }, (_, i) => ({ i, text: `é—${'x'.repeat(900)}` }));
    const host: HostIdentity = { pid: process.pid, token: 'fixture', socket: join(root, 's') };
    // An odd chunk size splits multi-byte characters across socket reads.
    server = await replyServer(host.socket, () => JSON.stringify({ value }), 1021);
    // Re-measuring the accumulated reply on every chunk made decoding quadratic.
    // The test context restores the spy even when the request rejects.
    const byteLength = t.mock.method(Buffer, 'byteLength');
    const decoded = await requestHost<typeof value>(host, { method: 'list', owner: 'owner' });
    const remeasured = byteLength.mock.calls.filter(
      (call) => typeof call.arguments[0] === 'string' && call.arguments[0].length > 1024 * 1024,
    ).length;
    assert.equal(remeasured, 0, 'the reply is measured in bytes, not re-measured as a string');
    assert.deepEqual(decoded, value);
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the bounded reader keeps a message of exactly its limit and refuses one byte more', () => {
  let overflows = 0;
  const reader = collectBoundedUtf8(4, () => (overflows += 1));
  reader.push(Buffer.from([0xc3]));
  reader.push(Buffer.from([0xa9, 0x61, 0x62]));
  assert.equal(overflows, 0);
  assert.equal(reader.text(), 'éab');
  reader.push(Buffer.from('c'));
  assert.equal(overflows, 1);
});

test('the list route returns summaries when an older host still sends full rows', async () => {
  const full = fixtureInfo('/repo', true, false);
  const { availableCommands: _commands, instructions: _instructions, ...summary } = full;
  const olderHost = new (class extends NativeSessionClient {
    override async list(): Promise<NativeSessionInfo[]> {
      return [full, summary];
    }
  })('/unused-native-host-fixture');
  const result = await routeNativeSession(olderHost, 'owner', Methods.NATIVE_SESSION_LIST, {
    executionNodeId: 'local',
  });
  assert.deepEqual(result, { sessions: [summary, summary] });
  // A row that is already a summary passes through without a copy.
  assert.equal(Reflect.get(result, 'sessions')[1], summary);
});

test(
  'a session closed under the running host reuses its row until a rename changes it',
  { timeout: 5000 },
  async () => {
    const fixture = setup();
    const manager = new NativeSessionManager(fixture.root);
    try {
      const { id } = await manager.create('owner', { runner: 'codex', cwd: fixture.cwd });
      const row = () => manager.list('owner').find((candidate) => candidate.id === id)!;
      assert.notEqual(row(), row(), 'a live session is listed fresh each time');
      await manager.close('owner', id);
      await until(() => row().state === 'closed' && row().processStopped === true);
      const settled = row();
      assert.equal(row(), settled);
      manager.rename('owner', id, 'renamed');
      const renamed = row();
      assert.notEqual(renamed, settled);
      assert.equal(renamed.name, 'renamed');
      assert.equal(row(), renamed);
    } finally {
      // Stops the runner even when an assertion failed first; close confirms the process exit.
      for (const session of manager.list('owner')) await manager.close('owner', session.id);
      fixture.restore();
    }
  },
);

test(
  'the list cutoff drops a stalled request accepted before it and refuses one after it',
  {
    timeout: 2000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-cutoff-'));
    const host: HostIdentity = { pid: process.pid, token: 'fixture', socket: join(root, 's') };
    let accepted = false;
    // Reads every request and never replies, as a stalled host does.
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      accepted = true;
      connection.resume();
    });
    await new Promise<void>((resolve) => server.listen(host.socket, resolve));
    const cutoff = cutOffAfter(server, 60_000);
    try {
      const before = requestHost(host, { method: 'list', owner: 'owner' });
      await until(() => accepted);
      cutoff.fire();
      await assert.rejects(before);
      await assert.rejects(requestHost(host, { method: 'list', owner: 'owner' }));
    } finally {
      cutoff.cancel();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
