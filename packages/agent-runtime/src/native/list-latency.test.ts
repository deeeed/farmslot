import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import type { HostIdentity } from './ipc.js';
import { requestHost } from './ipc-transport.js';
import { NativeSessionManager } from './manager.js';

const SESSIONS = 150;
/** Ticket budget: list p95 under 2 s, and no single call holding the loop over 200 ms. */
const LIST_P95_BUDGET_MS = 2000;
const SINGLE_CALL_BUDGET_MS = 200;
/** A ~6.5 MB reply decodes in ~50 ms; re-measuring the reply on every chunk took over 1.2 s. */
const LARGE_REPLY_BUDGET_MS = 500;

/** A real Claude session advertises ~170 skills; the catalog dominated each list row. */
const catalog = Array.from({ length: 170 }, (_, i) => ({
  name: `skill-${i}`,
  source: 'skill' as const,
  description: `Fixture skill ${i}: ${'a representative long skill description. '.repeat(3)}`,
}));

function seed(root: string): void {
  for (let i = 0; i < SESSIONS; i += 1) {
    const id = randomUUID();
    const settled = i % 25 !== 0;
    const info: NativeSessionInfo = {
      id,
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
      ...(i % 6 ? { workerManaged: true, workerLeaseId: randomUUID() } : {}),
      state: settled ? 'closed' : 'idle',
      instructions: { sources: ['AGENTS.md'] },
      availableCommands: catalog,
      capabilities: { streaming: true, tools: true, approvals: true, interrupt: true },
      ...(settled ? { processStopped: true, processStopReason: 'process-exit' as const } : {}),
    };
    writeFileSync(join(root, `${id}.journal`), `${JSON.stringify({ info, context: {} })}\n`, {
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

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

test('native session list over 150 sessions returns summary rows within the latency budget', async () => {
  const root = mkdtempSync(join(tmpdir(), 'native-list-'));
  let server: Server | undefined;
  try {
    seed(root);
    const manager = new NativeSessionManager(root);
    const host: HostIdentity = { pid: process.pid, token: 'fixture', socket: join(root, 's') };
    server = await replyServer(
      host.socket,
      () => JSON.stringify({ value: manager.list('owner') }),
      16 * 1024,
    );
    const durations: number[] = [];
    let rows: NativeSessionInfo[] = [];
    for (let i = 0; i < 20; i += 1) {
      const started = performance.now();
      rows = await requestHost<NativeSessionInfo[]>(host, { method: 'list', owner: 'owner' });
      durations.push(performance.now() - started);
    }
    assert.equal(rows.length, SESSIONS);
    assert.ok(rows.every((row) => !('availableCommands' in row) && !('instructions' in row)));
    assert.ok(percentile(durations, 95) < LIST_P95_BUDGET_MS, `p95 ${percentile(durations, 95)}`);
    assert.ok(Math.max(...durations) < SINGLE_CALL_BUDGET_MS, `max ${Math.max(...durations)}`);
    // Settled sessions are computed once; a later list reuses their rows.
    const settled = manager.list('owner').filter((row) => row.state === 'closed');
    const again = new Map(manager.list('owner').map((row) => [row.id, row]));
    assert.ok(settled.length > 0 && settled.every((row) => again.get(row.id) === row));
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('host replies of several megabytes decode in one pass, across split UTF-8 characters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'native-reply-'));
  let server: Server | undefined;
  try {
    const value = Array.from({ length: 7000 }, (_, i) => ({ i, text: `é—${'x'.repeat(900)}` }));
    const host: HostIdentity = { pid: process.pid, token: 'fixture', socket: join(root, 's') };
    // An odd chunk size splits multi-byte characters across socket reads.
    server = await replyServer(host.socket, () => JSON.stringify({ value }), 1021);
    const started = performance.now();
    const decoded = await requestHost<typeof value>(host, { method: 'list', owner: 'owner' });
    const elapsed = performance.now() - started;
    assert.deepEqual(decoded, value);
    assert.ok(elapsed < LARGE_REPLY_BUDGET_MS, `decode took ${Math.round(elapsed)} ms`);
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
