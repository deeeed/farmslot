import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionListResult, NativeSessionSummary } from '@farmslot/protocol';

import { NativeStallMonitor, nativeStalls } from './native-stalls.js';

const now = Date.parse('2026-12-12T10:00:00.000Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

function row(id: string, fields: Partial<NativeSessionSummary>): NativeSessionSummary {
  return {
    id,
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: `native-${id}`,
    ownerPrincipalId: 'owner',
    executionNodeId: 'node-a',
    accountContextId: 'account',
    cwd: '/work',
    executable: 'claude',
    version: '2.1.341',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    state: 'idle',
    ...fields,
  };
}

test('a stall is raised only past its threshold: approval 5 min, queued input 10 min, a turn 30 min', () => {
  const stalls = nativeStalls(
    'node-a',
    [
      row('fresh', {
        state: 'waiting',
        pendingRequestSince: ago(4),
        queuedInputSince: ago(9),
        turnStartedAt: ago(29),
      }),
      row('approval', { state: 'waiting', pendingRequestSince: ago(6), turnStartedAt: ago(40) }),
      row('queued', { state: 'idle', queuedInputSince: ago(11) }),
      row('turn', { state: 'running', name: 'lead', turnStartedAt: ago(31) }),
    ],
    now,
  );
  assert.deepEqual(
    stalls.map((stall) => [stall.sessionId, stall.kind]),
    [
      ['approval', 'approval'],
      ['queued', 'queued'],
      ['turn', 'turn'],
    ],
  );
  // The id names the stall, so a later stall of the same session alerts again.
  assert.equal(stalls[2].id, `native-stall:node-a:turn:turn:${ago(31)}`);
  assert.equal(stalls[2].name, 'lead');
});

test('the monitor covers every host, keeps an unreachable host’s last stalls and wakes only on change', async () => {
  let pages: Record<string, NativeSessionListResult | Error> = {
    'node-a': { sessions: [row('a', { state: 'running', turnStartedAt: ago(45) })] },
    'node-b': { sessions: [row('b', { state: 'waiting', pendingRequestSince: ago(7) })] },
  };
  let changes = 0;
  const monitor = new NativeStallMonitor(
    () => changes++,
    () =>
      new Map([
        ['node-a', 'owner-a'],
        ['node-b', 'owner-b'],
      ]),
    async (owner, node) => {
      assert.equal(owner, `owner-${node.slice(-1)}`);
      const page = pages[node];
      if (page instanceof Error) throw page;
      return page;
    },
  );
  await monitor.tick(now);
  assert.deepEqual(
    monitor.current().map((stall) => [stall.executionNodeId, stall.kind]),
    [
      ['node-a', 'turn'],
      ['node-b', 'approval'],
    ],
  );
  assert.equal(changes, 1);
  await monitor.tick(now);
  assert.equal(changes, 1);

  pages = { 'node-a': new Error('host offline'), 'node-b': { sessions: [] } };
  await monitor.tick(now);
  assert.deepEqual(
    monitor.current().map((stall) => [stall.executionNodeId, stall.kind]),
    [['node-a', 'turn']],
  );
  assert.equal(changes, 2);
});
