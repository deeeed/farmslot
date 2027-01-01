import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  deriveNativeSessionActivity,
  type NativeCommandReceipt,
  type NativeSessionCapabilities,
  type NativeSessionEvent,
  type NativeSessionWatch,
  normalizeNativeSessionWatchCreate,
  parseNativeWatchDuration,
  parseNativeWatchPrRef,
} from '../src/index.js';

const SESSION = '11111111-2222-4333-8444-555555555555';
const capabilities: NativeSessionCapabilities = {
  modes: ['default'],
  streaming: true,
  tools: true,
  approvals: true,
  questions: true,
  interrupt: true,
  resume: true,
  cancelQueued: true,
};
let sequence = 0;
function event(partial: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>) {
  sequence += 1;
  return {
    sessionId: SESSION,
    sequence,
    generation: 'g1',
    at: '2026-12-19T00:00:00.000Z',
    ...partial,
  } satisfies NativeSessionEvent;
}

test('activity lists the running command with its full command line, elapsed time and output tail', () => {
  const events = [
    event({ type: 'turn.started', commandId: 'c1' }),
    event({
      type: 'tool.started',
      nativeId: 't1',
      tool: {
        name: 'Bash',
        kind: 'command',
        command: 'yarn test --runInBand packages/a',
        status: 'in_progress',
      },
    }),
    event({ type: 'tool.output.delta', nativeId: 't1', chunk: 'line 1\nline 2\n' }),
    event({
      type: 'tool.started',
      nativeId: 't2',
      at: '2026-12-19T00:00:30.000Z',
      tool: { name: 'Read', input: { path: '/a' } },
    }),
    event({ type: 'tool.completed', nativeId: 't2', tool: { name: 'Read' } }),
  ];
  const receipts: NativeCommandReceipt[] = [
    {
      generation: 'g1',
      commandId: 'q1',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'next please',
    },
  ];
  const watches: NativeSessionWatch[] = [
    {
      id: 'w_1',
      sessionId: SESSION,
      executionNodeId: 'local',
      state: 'active',
      ticks: 0,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      spec: { kind: 'timer', fireAt: '2026-12-19T00:05:00.000Z' },
      nextFireAt: '2026-12-19T00:05:00.000Z',
      label: 'recheck',
    },
    {
      id: 'w_2',
      sessionId: SESSION,
      executionNodeId: 'local',
      state: 'fired',
      ticks: 1,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      spec: { kind: 'run', runId: 'r1', states: ['done'] },
    },
  ];
  const activity = deriveNativeSessionActivity({
    session: { state: 'running', generation: 'g1', capabilities },
    events,
    receipts,
    watches,
    nowMs: Date.parse('2026-12-19T00:04:00.000Z'),
  });
  assert.equal(activity.inFlightTools.length, 1, 'the completed Read is gone');
  const [tool] = activity.inFlightTools;
  assert.equal(tool!.command, 'yarn test --runInBand packages/a');
  assert.equal(tool!.elapsedMs, 240_000);
  assert.match(tool!.outputTail ?? '', /line 1\nline 2/u);
  assert.equal(activity.queuedCommands.length, 1);
  assert.equal(activity.queuedCommands[0]!.preview, 'next please');
  assert.equal(activity.queuedCommands[0]!.blockedBy, 'Waits for the running turn (Bash, 4m)');
  assert.deepEqual(
    activity.activeWatches.map((w) => [w.id, w.label, w.dueInMs]),
    [['w_1', 'recheck', 60_000]],
  );
  assert.deepEqual(activity.pill, {
    activeCount: 2,
    watchCount: 1,
    blocked: false,
    label: '2 active · 1 watch',
  });
});

test('an open approval blocks queued work, and an idle session shows no stale tools', () => {
  const pending = [
    event({
      type: 'approval.requested',
      request: {
        id: 'r1',
        title: 'Run rm -rf build?',
        tool: { name: 'Bash', command: 'rm -rf build' },
      },
    }),
  ];
  const receipts: NativeCommandReceipt[] = [
    {
      generation: 'g1',
      commandId: 'q1',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'after',
    },
  ];
  const tools = [event({ type: 'tool.started', nativeId: 'x', tool: { name: 'Bash' } })];
  const waiting = deriveNativeSessionActivity({
    session: { state: 'waiting', generation: 'g1', capabilities },
    events: tools,
    receipts,
    pendingRequests: pending,
    nowMs: Date.parse('2026-12-19T00:00:10.000Z'),
  });
  assert.equal(waiting.pendingRequests[0]!.command, 'rm -rf build');
  assert.equal(waiting.queuedCommands[0]!.blockedBy, 'Blocked on approval: Run rm -rf build?');
  assert.equal(waiting.pill.blocked, true);
  const submitting = deriveNativeSessionActivity({
    session: { state: 'waiting', generation: 'g1', capabilities },
    events: [],
    receipts,
    pendingRequests: [],
    nowMs: Date.parse('2026-12-19T00:00:10.000Z'),
  });
  assert.equal(submitting.queuedCommands[0]!.blockedBy, 'Waits for the submitted turn to start');
  assert.equal(submitting.pill.blocked, false);
  const idle = deriveNativeSessionActivity({
    session: { state: 'idle', generation: 'g1', capabilities },
    events: tools,
  });
  assert.deepEqual(idle.inFlightTools, []);
  assert.equal(idle.pill.label, '');
});

test('watch create params: durations, PR refs, bounds and the maxTicks cap', () => {
  assert.equal(parseNativeWatchDuration('2s'), 2_000);
  assert.equal(parseNativeWatchDuration('5m'), 300_000);
  assert.equal(parseNativeWatchDuration('90'), 90_000);
  assert.equal(parseNativeWatchDuration('soon'), undefined);
  assert.deepEqual(parseNativeWatchPrRef('deeeed/farmslot#3088'), {
    repo: 'deeeed/farmslot',
    number: 3088,
  });
  assert.deepEqual(parseNativeWatchPrRef('https://github.com/o/r/pull/7'), {
    repo: 'o/r',
    number: 7,
  });
  const now = Date.parse('2026-12-19T00:00:00.000Z');
  const timer = normalizeNativeSessionWatchCreate(
    { sessionId: SESSION, watch: { kind: 'timer', afterMs: 2_000 } },
    now,
  );
  assert.ok(timer.ok);
  assert.deepEqual(timer.value.spec, { kind: 'timer', fireAt: '2026-12-19T00:00:02.000Z' });
  const run = normalizeNativeSessionWatchCreate(
    { sessionId: SESSION, watch: { kind: 'run', runId: 'abc' } },
    now,
  );
  assert.ok(run.ok);
  assert.deepEqual(run.value.spec, {
    kind: 'run',
    runId: 'abc',
    states: ['archived', 'cancelled', 'done', 'failed', 'needs-decision'],
  });
  for (const watch of [
    { kind: 'interval', intervalMs: 30_000, maxTicks: 97 },
    { kind: 'interval', intervalMs: 1_000, maxTicks: 3 },
    { kind: 'timer', afterMs: 10 },
    { kind: 'run', runId: 'abc', states: ['finished'] },
    { kind: 'pr', pr: 'not a pr' },
  ])
    assert.equal(
      normalizeNativeSessionWatchCreate({ sessionId: SESSION, watch }, now).ok,
      false,
      JSON.stringify(watch),
    );
  assert.equal(
    normalizeNativeSessionWatchCreate(
      { sessionId: SESSION, watch: { kind: 'timer', afterMs: 2_000 }, ownerPrincipalId: 'x' },
      now,
    ).ok,
    false,
    'no client-supplied owner fields',
  );
});
