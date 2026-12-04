import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  BacklogItem,
  QueueItem,
  Run,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';

import {
  buildSlotPendingWork,
  buildWorkGraphExecutionOverlay,
} from './work-graph-execution-overlay.js';

const now = '2026-06-29T00:00:00.000Z';

function backlog(overrides: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id: 'backlog-1',
    project: 'farmslot-farm',
    title: 'Build graph overlay',
    sourceKind: 'manual',
    sourceRef: 'MANUAL-000001',
    flowType: 'dev',
    status: 'ready',
    priority: 10,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function graph(overrides: Partial<WorkGraphProjection> = {}): WorkGraphProjection {
  return {
    graph: {
      id: 'graph-1',
      version: 1,
      project: 'farmslot-farm',
      title: 'Graph overlay v1',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'halt',
      scheduler: {},
      createdAt: now,
      updatedAt: now,
    },
    nodes: [
      {
        id: 'node-1',
        graphId: 'graph-1',
        kind: 'backlog',
        backlogItemId: 'backlog-1',
        status: 'ready',
        waitingOn: [],
        updatedAt: now,
      },
    ],
    edges: [],
    gates: [],
    ledger: [],
    ...overrides,
  };
}

function slot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'macwork-ff-1',
    machine: 'gohan',
    platform: 'mac',
    project: 'farmslot-farm',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'codex',
    model: 'gpt-5.5',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

function queue(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'queue-1',
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'MANUAL-000001',
    priority: 10,
    createdAt: now,
    status: 'queued',
    backlogItemId: 'backlog-1',
    workGraphId: 'graph-1',
    workNodeId: 'node-1',
    ...overrides,
  };
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'farmslot-farm',
    ticketOrPr: 'MANUAL-000001',
    slotId: 'macwork-ff-1',
    branch: 'main',
    taskFile: 'TASK.md',
    steps: [],
    decisions: [],
    metrics: { runner: 'codex', model: 'gpt-5.5', nudgeCount: 0 },
    createdAt: now,
    updatedAt: now,
    backlogItemId: 'backlog-1',
    workGraphId: 'graph-1',
    workNodeId: 'node-1',
    ...overrides,
  };
}

test('overlay marks a ready backlog node with visible candidate slots', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog()],
    queueItems: [],
    runs: [],
    slots: [slot()],
  });
  const node = overlay.byNodeId.get('node-1');
  assert.equal(node?.executionStatus, 'ready');
  assert.equal(node?.editableConfig, true);
  assert.equal(node?.visibleCandidateSlots[0]?.ready, true);
});

test('overlay explains queued work waiting for allowed busy slot', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog({ allowedSlots: ['macwork-ff-1'], queuedQueueItemId: 'queue-1' })],
    queueItems: [queue({ allowedSlots: ['macwork-ff-1'] })],
    runs: [],
    slots: [slot({ lifecycle: 'busy', phase: 'working', agent: 'working' })],
  });
  const node = overlay.byNodeId.get('node-1');
  assert.equal(node?.executionStatus, 'waiting-for-slot');
  assert.match(node?.blockers[0]?.message ?? '', /busy/);
});

test('overlay treats held slots as not generally dispatch-ready', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog({ allowedSlots: ['macwork-ff-1'], queuedQueueItemId: 'queue-1' })],
    queueItems: [queue({ allowedSlots: ['macwork-ff-1'] })],
    runs: [],
    slots: [slot({ lifecycle: 'held' })],
  });
  const node = overlay.byNodeId.get('node-1');
  assert.equal(node?.executionStatus, 'waiting-for-slot');
  assert.match(node?.blockers[0]?.message ?? '', /held/);
});

test('overlay flags queued graph work with no visible candidate slots', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog({ queuedQueueItemId: 'queue-1' })],
    queueItems: [queue({ allowedSlots: ['missing-slot'] })],
    runs: [],
    slots: [slot()],
  });
  const node = overlay.byNodeId.get('node-1');
  assert.equal(node?.executionStatus, 'waiting-for-slot');
  assert.equal(node?.blockers[0]?.kind, 'slot-unavailable');
});

test('overlay preserves needs-attention graph status over dependency-ready fallthrough', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph({
      nodes: [
        {
          id: 'node-1',
          graphId: 'graph-1',
          kind: 'backlog',
          backlogItemId: 'backlog-1',
          status: 'needs-attention',
          waitingOn: [{ kind: 'policy', detail: 'Unlock failed: queue rejected item' }],
          updatedAt: now,
        },
      ],
    }),
    backlogItems: [backlog({ lastDispatchError: 'queue rejected item' })],
    queueItems: [],
    runs: [],
    slots: [slot()],
  });
  const node = overlay.byNodeId.get('node-1');
  assert.equal(node?.executionStatus, 'needs-attention');
  assert.match(node?.summary ?? '', /Unlock failed/);
});

test('overlay uses run state before queue state for active execution', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog({ queuedQueueItemId: 'queue-1', runId: 'run-1' })],
    queueItems: [queue()],
    runs: [run({ status: 'human-gating' })],
    slots: [slot({ lifecycle: 'busy', phase: 'review-gate', currentRunId: 'run-1' })],
  });
  assert.equal(overlay.byNodeId.get('node-1')?.executionStatus, 'gated');
});

test('overlay flags terminal graph nodes with live gated run linkage', () => {
  const overlay = buildWorkGraphExecutionOverlay({
    graph: graph({
      nodes: [
        {
          id: 'node-1',
          graphId: 'graph-1',
          kind: 'backlog',
          backlogItemId: 'backlog-1',
          status: 'succeeded',
          waitingOn: [],
          updatedAt: now,
        },
      ],
    }),
    backlogItems: [backlog({ runId: 'run-1' })],
    queueItems: [],
    runs: [run({ status: 'human-gating' })],
    slots: [slot({ lifecycle: 'busy', phase: 'review-gate', currentRunId: 'run-1' })],
  });
  assert.equal(overlay.byNodeId.get('node-1')?.executionStatus, 'needs-attention');
});

test('slot pending work groups queued and running graph work by slot', () => {
  const pending = buildSlotPendingWork({
    slots: [slot(), slot({ slot: 'macwork-ff-2' })],
    backlogItems: [backlog()],
    queueItems: [queue({ allowedSlots: ['macwork-ff-2'] })],
    runs: [run()],
    workGraphs: [graph()],
  });
  assert.equal(pending.get('macwork-ff-1')?.running.length, 1);
  assert.equal(pending.get('macwork-ff-2')?.queued.length, 1);
});

test('overlay surfaces ADR-075 multiplex badges for detached CI watch and restore-queued runs', () => {
  const ciParkedOverlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog({ runId: 'run-1' })],
    queueItems: [],
    runs: [
      run({
        status: 'ci-watching',
        detachedCiWatch: true,
        park: {
          version: 1,
          operationId: 'op-1',
          previewId: 'prev-1',
          runId: 'run-1',
          generation: 1,
          machine: 'macwork',
          slotId: 'macwork-ff-1',
          mode: 'release',
          phase: 'parked',
          prePauseStatus: 'ci-watching',
          prePauseCurrentStep: null,
          resourceManifest: { capturedAt: now, resources: [], capabilityLeases: [] },
          recoveryHandle: null,
          slotDisposition: 'freed',
          detachedCiWatch: true,
          errors: [],
          residuals: { runner: 'stopped', resources: [] },
          createdAt: now,
          updatedAt: now,
        },
      }),
    ],
    slots: [slot()],
  });
  assert.equal(ciParkedOverlay.byNodeId.get('node-1')?.multiplexBadge, 'Parked · CI watch');

  const restoreOverlay = buildWorkGraphExecutionOverlay({
    graph: graph(),
    backlogItems: [backlog({ runId: 'run-1' })],
    queueItems: [],
    runs: [
      run({
        status: 'needs-decision',
        park: {
          version: 1,
          operationId: 'op-2',
          previewId: 'prev-2',
          runId: 'run-1',
          generation: 2,
          machine: 'macwork',
          slotId: 'macwork-ff-1',
          mode: 'release',
          phase: 'parked',
          prePauseStatus: 'needs-decision',
          prePauseCurrentStep: null,
          resourceManifest: { capturedAt: now, resources: [], capabilityLeases: [] },
          recoveryHandle: null,
          slotDisposition: 'freed',
          restorePending: true,
          restoreQueueItemId: 'q-restore-1',
          errors: [],
          residuals: { runner: 'stopped', resources: [] },
          createdAt: now,
          updatedAt: now,
        },
      }),
    ],
    slots: [slot()],
  });
  assert.equal(restoreOverlay.byNodeId.get('node-1')?.multiplexBadge, 'Restore queued');
});
