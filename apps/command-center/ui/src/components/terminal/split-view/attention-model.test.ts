import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  SlotQueueWait,
  SlotStatus,
  TmuxWorkerSummary,
} from '@farmslot/protocol';
import { NATIVE_LIVENESS_QUIET_MAX_MS } from '@farmslot/protocol';

import { RUN_STALE_AFTER_MS } from '../../runs/run-list-model.js';

import {
  classifyCopilotAttention,
  classifyNativeSessionAttention,
  classifyPaneAttention,
  classifyRunAttention,
  classifySlotAttention,
  classifyTmuxWorkerAttention,
  matchesAttentionFilter,
} from './attention-model.js';
import { summarizeSessionsAttention } from './attention-summary.js';

const BASE_NOW_MS = Date.parse('2026-12-07T12:00:00.000Z');

function makeNative(id: string, overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id,
    executionNodeId: 'node-a',
    runner: 'claude',
    model: 'sonnet',
    cwd: '/workspace/alpha-app',
    state: 'running',
    ...overrides,
  } as NativeSessionInfo;
}

function makeRun(id: string, overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id,
    project: 'alpha-app',
    slotId: 'node-a-1',
    status: 'monitoring',
    flowType: 'dev',
    mode: 'autonomous',
    lane: 'primary',
    ticketOrPr: 'TASK-101',
    branch: 'feat/demo',
    createdAt: '2026-12-07T11:00:00.000Z',
    updatedAt: '2026-12-07T11:55:00.000Z',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'sonnet' },
    ...overrides,
  } as RunListRow;
}

function makeSlot(slot: string, overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot,
    machine: 'node-a',
    platform: 'cli',
    project: 'alpha-app',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

function makeWorker(
  session: string,
  overrides: Partial<TmuxWorkerSummary> = {},
): TmuxWorkerSummary {
  return {
    ref: { nodeId: 'node-a', session, target: '%1', window: '0', pane: '0' },
    status: { label: 'running', source: 'tmux', confidence: 'medium', state: 'active' },
    ...overrides,
  };
}

test('classifyNativeSessionAttention separates needs-input, stalled, working, and idle', () => {
  const recentIso = new Date(BASE_NOW_MS - 30_000).toISOString();
  const staleIso = new Date(BASE_NOW_MS - NATIVE_LIVENESS_QUIET_MAX_MS - 60_000).toISOString();

  assert.equal(
    classifyNativeSessionAttention(makeNative('s-pending'), {
      pendingRequestsCount: 2,
      nowMs: BASE_NOW_MS,
    }).kind,
    'needs-input',
  );
  assert.equal(
    classifyNativeSessionAttention(
      makeNative('s-wait', { state: 'waiting', pendingRequestSince: recentIso }),
      {
        nowMs: BASE_NOW_MS,
      },
    ).kind,
    'needs-input',
  );
  assert.equal(
    classifyNativeSessionAttention(
      makeNative('s-submitting', { state: 'waiting', queuedCount: 1 }),
      {
        nowMs: BASE_NOW_MS,
      },
    ).kind,
    'working',
  );
  const queuedIdle = classifyNativeSessionAttention(
    makeNative('s-queued', { state: 'idle', queuedCount: 2 }),
    { nowMs: BASE_NOW_MS },
  );
  assert.equal(queuedIdle.kind, 'working');
  assert.equal(queuedIdle.label, 'Queued');
  assert.equal(
    classifyNativeSessionAttention(
      makeNative('s-approval', { state: 'idle', approvalModePending: 'bypass' }),
      { nowMs: BASE_NOW_MS },
    ).kind,
    'needs-input',
  );
  assert.equal(
    classifyNativeSessionAttention(makeNative('s-fail', { state: 'failed', error: 'crashed' }), {
      nowMs: BASE_NOW_MS,
    }).kind,
    'needs-input',
  );
  assert.equal(
    classifyNativeSessionAttention(
      makeNative('s-closed', { state: 'closed', error: 'old crash' }),
      {
        nowMs: BASE_NOW_MS,
      },
    ).kind,
    'idle',
  );
  assert.equal(
    classifyNativeSessionAttention(makeNative('s-stale', { state: 'running' }), {
      lastEventAt: staleIso,
      nowMs: BASE_NOW_MS,
    }).kind,
    'stalled',
  );
  assert.equal(
    classifyNativeSessionAttention(makeNative('s-live', { state: 'running' }), {
      lastEventAt: recentIso,
      nowMs: BASE_NOW_MS,
    }).kind,
    'working',
  );
  assert.equal(
    classifyNativeSessionAttention(makeNative('s-idle', { state: 'idle' }), { nowMs: BASE_NOW_MS })
      .kind,
    'idle',
  );
});

test('classifyCopilotAttention checks linked session, pending requests, and runtime status', () => {
  const copilot = { status: 'running', runner: 'claude', model: 'opus' } as CopilotRuntimeSession;
  assert.equal(classifyCopilotAttention(copilot).kind, 'working');
  const pendingOne = classifyCopilotAttention(copilot, undefined, { pendingRequestsCount: 1 });
  assert.equal(pendingOne.kind, 'needs-input');
  assert.equal(pendingOne.detail, '1 pending request');
  assert.equal(classifyCopilotAttention({ ...copilot, status: 'failed' }).kind, 'needs-input');
  assert.equal(
    classifyCopilotAttention(
      copilot,
      makeNative('cp', { state: 'waiting', pendingRequestSince: '2026-12-07T11:59:00.000Z' }),
    ).kind,
    'needs-input',
  );
  assert.equal(
    classifyCopilotAttention(copilot, makeNative('cp-submitting', { state: 'waiting' })).kind,
    'working',
  );
  assert.equal(classifyCopilotAttention({ ...copilot, status: 'stopped' }).kind, 'idle');
});

test('classifyRunAttention reuses runProgressSummary thresholds for blocked, decisions, operator waits, and stalled', () => {
  const recentIso = new Date(BASE_NOW_MS - 60_000).toISOString();
  const tenMinAgoIso = new Date(BASE_NOW_MS - 10 * 60_000).toISOString();
  const staleRunIso = new Date(BASE_NOW_MS - RUN_STALE_AFTER_MS - 120_000).toISOString();

  assert.equal(
    classifyRunAttention(makeRun('r-blocked', { status: 'blocked' }), { nowMs: BASE_NOW_MS }).kind,
    'needs-input',
  );
  assert.equal(
    classifyRunAttention(makeRun('r-gate', { status: 'human-gating' }), { nowMs: BASE_NOW_MS })
      .kind,
    'needs-input',
  );
  assert.equal(
    classifyRunAttention(
      makeRun('r-decision', {
        status: 'monitoring',
        decisions: [
          {
            id: 'd-1',
            type: 'plan_confirmation',
            title: 'Approve PR',
            description: 'Ready',
            actions: [],
            createdAt: recentIso,
          },
        ],
      }),
      { nowMs: BASE_NOW_MS },
    ).kind,
    'needs-input',
  );
  assert.equal(
    classifyRunAttention(
      makeRun('r-wait', {
        status: 'monitoring',
        waitingForOperator: {
          who: 'operator',
          reason: 'Need credentials',
          since: recentIso,
          contextId: 'primary',
          attemptId: 'att-1',
        },
      }),
      { nowMs: BASE_NOW_MS },
    ).kind,
    'needs-input',
  );
  assert.equal(
    classifyRunAttention(
      makeRun('r-prep-10m', {
        status: 'preparing',
        createdAt: tenMinAgoIso,
        startedAt: tenMinAgoIso,
        statusChangedAt: tenMinAgoIso,
        steps: [{ name: 'prepare', status: 'running', startedAt: tenMinAgoIso }],
      }),
      { nowMs: BASE_NOW_MS },
    ).kind,
    'working',
  );
  assert.equal(
    classifyRunAttention(
      makeRun('r-stalled', {
        status: 'monitoring',
        createdAt: staleRunIso,
        startedAt: staleRunIso,
        statusChangedAt: staleRunIso,
        monitorState: {
          nudgeCount: 1,
          lastPollAt: recentIso,
          startedAt: staleRunIso,
          lastStructuredProgressAt: staleRunIso,
        },
      }),
      { nowMs: BASE_NOW_MS },
    ).kind,
    'stalled',
  );
  assert.equal(
    classifyRunAttention(
      makeRun('r-healthy', {
        status: 'monitoring',
        createdAt: staleRunIso,
        monitorState: {
          nudgeCount: 0,
          lastPollAt: recentIso,
          startedAt: staleRunIso,
          lastStructuredProgressAt: recentIso,
        },
      }),
      { nowMs: BASE_NOW_MS },
    ).kind,
    'working',
  );
  assert.equal(
    classifyRunAttention(makeRun('r-done', { status: 'done' }), { nowMs: BASE_NOW_MS }).kind,
    'idle',
  );
});

test('classifyTmuxWorkerAttention and classifySlotAttention handle attention and stall states', () => {
  assert.equal(
    classifyTmuxWorkerAttention(
      makeWorker('w-wait', {
        status: {
          label: 'waiting for input',
          source: 'hook',
          confidence: 'high',
          state: 'waiting',
          requiresAttention: true,
          attentionReason: 'waiting',
        },
      }),
    ).kind,
    'needs-input',
  );
  assert.equal(
    classifyTmuxWorkerAttention(
      makeWorker('w-stale', {
        status: {
          label: 'stale signal',
          source: 'hook',
          confidence: 'low',
          state: 'stale',
          stale: true,
          requiresAttention: true,
          attentionReason: 'stale-signal',
        },
      }),
    ).kind,
    'stalled',
  );
  assert.equal(classifyTmuxWorkerAttention(makeWorker('w-run')).kind, 'working');
  assert.equal(classifyTmuxWorkerAttention(undefined).kind, 'idle');

  // Idle runner hook (e.g. hook Stop) must not raise red needs-input.
  const idleHook = classifyTmuxWorkerAttention(
    makeWorker('w-idle-hook', {
      status: {
        label: 'hook Stop',
        source: 'hook',
        confidence: 'high',
        state: 'idle',
        requiresAttention: true,
        attentionReason: 'idle',
      },
    }),
  );
  assert.equal(idleHook.kind, 'idle');

  // Observability-degraded is an amber stalled state, not red needs-input.
  const degraded = classifyTmuxWorkerAttention(
    makeWorker('w-degraded', {
      status: {
        label: 'observability liveness lapsed',
        source: 'hook',
        confidence: 'low',
        state: 'stale',
        stale: true,
        requiresAttention: true,
        attentionReason: 'observability-degraded',
      },
    }),
  );
  assert.equal(degraded.kind, 'stalled');
  assert.equal(degraded.label, 'Observability degraded');
  assert.equal(degraded.detail, 'observability liveness lapsed');

  // Bare interactive tmux shell without explicit requiresAttention never triggers needs-input.
  for (const label of ['zsh in tmux', 'bash in tmux', 'sh in tmux', 'fish in tmux']) {
    const bareShell = classifyTmuxWorkerAttention(
      makeWorker('w-shell', {
        status: {
          label,
          source: 'tmux',
          confidence: 'medium',
          state: 'waiting',
        },
      }),
    );
    assert.equal(bareShell.kind, 'idle', `${label} should classify as idle`);
  }

  // Non-shell tmux process in waiting state still surfaces needs-input.
  const waitingAgent = classifyTmuxWorkerAttention(
    makeWorker('w-agent', {
      status: {
        label: 'codex in tmux',
        source: 'tmux',
        confidence: 'medium',
        state: 'waiting',
      },
    }),
  );
  assert.equal(waitingAgent.kind, 'needs-input');

  const slot = makeSlot('node-a-1', { lifecycle: 'busy', phase: 'review-gate' });
  assert.equal(classifySlotAttention(slot, []).kind, 'needs-input');
  assert.equal(
    classifySlotAttention(makeSlot('node-a-2', { lifecycle: 'busy', phase: 'working' }), []).kind,
    'working',
  );
});

test('classifyPaneAttention resolves attention for every pane kind', () => {
  const staleIso = new Date(BASE_NOW_MS - NATIVE_LIVENESS_QUIET_MAX_MS - 60_000).toISOString();
  const nativeWaiting = makeNative('n-1', {
    state: 'waiting',
    pendingRequestSince: '2026-12-07T11:59:00.000Z',
  });
  const runBlocked = makeRun('run-1', { status: 'blocked', slotId: 'node-a-1' });
  const workerStale = makeWorker('tmux-1', {
    status: { label: 'stale', source: 'tmux', confidence: 'low', state: 'stale', stale: true },
  });
  const ctx = {
    slots: [makeSlot('node-a-1', { currentRunId: 'run-1' })],
    runs: [runBlocked],
    nativeSessions: [nativeWaiting],
    copilotSession: null,
    tmuxWorkers: [workerStale],
    nativeActivity: () => ({ lastEventAt: staleIso }),
    nowMs: BASE_NOW_MS,
  };

  assert.equal(
    classifyPaneAttention(
      { type: 'native', ref: { sessionId: 'n-1', executionNodeId: 'node-a' } },
      ctx,
    ).kind,
    'needs-input',
  );
  assert.equal(classifyPaneAttention({ type: 'run', runId: 'run-1' }, ctx).kind, 'needs-input');
  assert.equal(
    classifyPaneAttention({ type: 'worker', ref: workerStale.ref }, ctx).kind,
    'stalled',
  );
  assert.equal(
    classifyPaneAttention({ type: 'slot', slotId: 'node-a-1', index: 0 }, ctx).kind,
    'needs-input',
  );
});

test('summarizeSessionsAttention aggregates counts, deduplicates linked runs, and lists only untiled alerts', () => {
  const staleIso = new Date(BASE_NOW_MS - NATIVE_LIVENESS_QUIET_MAX_MS - 60_000).toISOString();
  const recentIso = new Date(BASE_NOW_MS - 30_000).toISOString();

  const nativeWaiting = makeNative('n-wait', {
    state: 'waiting',
    pendingRequestSince: recentIso,
    name: 'agent-1',
  });
  const nativeStaleTiled = makeNative('n-stale', { state: 'running', name: 'agent-2' });
  const nativeWorking = makeNative('n-ok', { state: 'running', name: 'agent-3' });
  const blockedRun = makeRun('run-blocked', { slotId: 'node-a-3', status: 'blocked' });
  const linkedTmuxWorker = makeWorker('slot-3', {
    linkedRunId: 'run-blocked',
    status: { label: 'waiting', source: 'hook', confidence: 'high', requiresAttention: true },
  });
  const slotOnlyLinkedWorker = makeWorker('slot-3-aux', {
    linkedSlotId: 'node-a-3',
    status: { label: 'waiting', source: 'hook', confidence: 'high', requiresAttention: true },
  });
  const adhocStaleWorker = makeWorker('adhoc-stale', {
    status: { label: 'stale', source: 'tmux', confidence: 'low', state: 'stale', stale: true },
  });

  const summary = summarizeSessionsAttention({
    standaloneNative: [nativeWaiting, nativeStaleTiled, nativeWorking],
    copilotSession: null,
    copilotActive: false,
    allNativeSessions: [nativeWaiting, nativeStaleTiled, nativeWorking],
    tmuxWorkers: [linkedTmuxWorker, slotOnlyLinkedWorker, adhocStaleWorker],
    activeRuns: [blockedRun],
    selectedNativeSessions: [{ sessionId: 'n-stale', executionNodeId: 'node-a' }],
    selectedRuns: [],
    selectedWorkers: [],
    selectedSlots: [],
    nativeActivity: (ref) =>
      ref.sessionId === 'n-stale' ? { lastEventAt: staleIso } : { lastEventAt: recentIso },
    nowMs: BASE_NOW_MS,
  });

  // blockedRun + linkedTmuxWorker counted once; nativeWaiting counted once => 2 needs-input
  assert.equal(summary.needsInputCount, 2);
  // nativeStaleTiled + adhocStaleWorker => 2 stalled
  assert.equal(summary.stalledCount, 2);
  assert.equal(summary.runningCount, 1);
  assert.equal(summary.attentionCount, 4);
  assert.equal(summary.activeCount, 5);
  assert.equal(summary.idleCount, 0);

  // n-stale is already tiled, so only untiled alerts appear (needs-input first, then stalled)
  assert.deepEqual(
    summary.untiledAlerts.map((item) => [item.status.kind, item.target.kind]),
    [
      ['needs-input', 'native'],
      ['needs-input', 'run'],
      ['stalled', 'worker'],
    ],
  );

  assert.equal(matchesAttentionFilter('needs-input', 'all'), true);
  assert.equal(matchesAttentionFilter('needs-input', 'attention'), true);
  assert.equal(matchesAttentionFilter('stalled', 'attention'), true);
  assert.equal(matchesAttentionFilter('working', 'attention'), false);
  assert.equal(matchesAttentionFilter('stalled', 'needs-input'), false);
  assert.equal(matchesAttentionFilter('stalled', 'stalled'), true);
  assert.deepEqual(
    (['needs-input', 'stalled', 'working', 'idle'] as const).map((kind) => [
      matchesAttentionFilter(kind, 'working'),
      matchesAttentionFilter(kind, 'active'),
      matchesAttentionFilter(kind, 'idle'),
    ]),
    [
      [false, true, false],
      [false, true, false],
      [true, true, false],
      [false, false, true],
    ],
  );
});

test('a run queued for a busy slot is working, not needing input', () => {
  const picker = (queue?: SlotQueueWait): RunListRow['decisions'][number] => ({
    id: 'd-queued',
    type: 'engine_no_suitable_slot',
    title: 'Waiting',
    description: '',
    actions: [],
    createdAt: new Date(BASE_NOW_MS - RUN_STALE_AFTER_MS - 120_000).toISOString(),
    payload: {
      kind: 'slot_picker',
      project: 'alpha-app',
      candidates: [],
      reason: 'no_free_slots',
      queue,
    },
  });
  const queued = classifyRunAttention(
    makeRun('r-queued', {
      status: 'slot-finding',
      decisions: [picker({ slots: [{ slotId: 'q-1' }], total: 1 })],
    }),
    { nowMs: BASE_NOW_MS },
  );
  assert.equal(queued.kind, 'working');
  assert.equal(queued.label, 'Queued');
  assert.equal(queued.detail, 'Queued: waiting for q-1');

  const blocked = classifyRunAttention(
    makeRun('r-blocked', {
      status: 'blocked',
      decisions: [picker()],
    }),
    { nowMs: BASE_NOW_MS },
  );
  assert.equal(blocked.kind, 'needs-input');
});
