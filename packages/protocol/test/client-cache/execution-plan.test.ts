import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOvernightDigest,
  buildSlotMultiplexerSummary,
  OVERNIGHT_MODE_DEFAULTS,
} from '../../src/client-cache/execution-plan.js';
import type { QueueItem } from '../../src/contracts/dispatch.js';
import type { MachineParkRecord, RunStatus } from '../../src/contracts/runs.js';
import type { SlotStatus } from '../../src/contracts/slots.js';
import type { RunListRow } from '../../src/runs/list-row.js';

function makeSlot(overrides: Partial<SlotStatus> & { slot: string }): SlotStatus {
  return {
    machine: 'laptop-1',
    platform: 'ios',
    project: 'acme-mobile',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: 'OK' },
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
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

function makePark(overrides: Partial<MachineParkRecord> = {}): MachineParkRecord {
  return {
    version: 1,
    operationId: 'op-1',
    previewId: 'prev-1',
    runId: 'run-1',
    generation: 2,
    machine: 'laptop-1',
    slotId: 'slot-1',
    mode: 'release',
    phase: 'parked',
    prePauseStatus: 'needs-decision',
    prePauseCurrentStep: null,
    resourceManifest: {
      capturedAt: '2026-12-04T20:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
    recoveryHandle: null,
    slotDisposition: 'freed',
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: '2026-12-04T20:00:00.000Z',
    updatedAt: '2026-12-04T20:00:00.000Z',
    parkedAt: '2026-12-04T20:00:00.000Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunListRow> & { id: string; status: RunStatus }): RunListRow {
  return {
    familyId: overrides.id,
    lane: 'production',
    flowType: 'fix-bug',
    project: 'acme-mobile',
    ticketOrPr: 'ACME-100',
    slotId: null,
    branch: 'fix/demo',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    createdAt: '2026-12-04T18:00:00.000Z',
    updatedAt: '2026-12-04T20:00:00.000Z',
    ...overrides,
  };
}

function makeQueueItem(overrides: Partial<QueueItem> & { id: string }): QueueItem {
  return {
    flowType: 'fix-bug',
    project: 'acme-mobile',
    ticketOrPr: 'ACME-200',
    priority: 10,
    createdAt: '2026-12-04T19:00:00.000Z',
    status: 'queued',
    ...overrides,
  };
}

test('OVERNIGHT_MODE_DEFAULTS exposes canonical ADR-075 defaults', () => {
  assert.deepEqual(OVERNIGHT_MODE_DEFAULTS, {
    waitPolicy: 'free-slot',
    onFailure: 'isolate',
    autoDispatch: true,
  });
});

test('buildSlotMultiplexerSummary projects active slots, restore lane, queued lane, and 0-slot parked categories', () => {
  const nowMs = Date.parse('2026-12-04T22:00:00.000Z');
  const slots: SlotStatus[] = [
    makeSlot({
      slot: 'slot-mobile-1',
      project: 'acme-mobile',
      lifecycle: 'busy',
      phase: 'working',
      agent: 'working',
      currentRunId: 'run-active',
      dispatchedAt: '2026-12-04T21:30:00.000Z',
    }),
    makeSlot({
      slot: 'slot-mobile-2',
      project: 'acme-mobile',
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
    }),
    makeSlot({
      slot: 'slot-disabled',
      project: 'acme-mobile',
      enabled: false,
      lifecycle: 'disabled',
    }),
  ];

  const runs: RunListRow[] = [
    makeRun({
      id: 'run-active',
      status: 'monitoring',
      slotId: 'slot-mobile-1',
      summary: 'Fix checkout rounding bug',
      startedAt: '2026-12-04T21:45:00.000Z',
    }),
    makeRun({
      id: 'run-parked-ci',
      status: 'ci-watching',
      slotId: 'slot-mobile-1',
      prNumber: 412,
      summary: 'Wait on CI for PR #412',
      detachedCiWatch: true,
      park: makePark({
        runId: 'run-parked-ci',
        slotId: 'slot-mobile-1',
        detachedCiWatch: true,
        detachedCiPrNumber: 412,
        detachedCiPrUrl: 'https://github.com/acme/repo/pull/412',
        parkedAt: '2026-12-04T21:10:00.000Z',
      }),
    }),
    makeRun({
      id: 'run-parked-decision',
      status: 'needs-decision',
      slotId: 'slot-mobile-1',
      summary: 'Approve migration plan',
      park: makePark({
        runId: 'run-parked-decision',
        slotId: 'slot-mobile-1',
        restorePending: true,
        restoreQueueItemId: 'q-restore-1',
        restoreTrigger: 'decision-resolved',
        parkedAt: '2026-12-04T21:20:00.000Z',
      }),
    }),
    makeRun({
      id: 'run-parked-paused',
      status: 'blocked',
      slotId: 'slot-mobile-2',
      summary: 'Paused for maintenance',
      park: makePark({
        runId: 'run-parked-paused',
        slotId: 'slot-mobile-2',
        parkedAt: '2026-12-04T21:00:00.000Z',
      }),
    }),
    makeRun({
      id: 'run-static-review',
      status: 'monitoring',
      flowType: 'review-pr',
      slotId: null,
      reviewWorkspace: {
        machine: 'laptop-1',
        executionNodeId: 'local',
        workspaceDir: '/tmp/review-1',
        repoDir: '/tmp/review-1/repo',
        taskDir: '/tmp/review-1/task',
        outputDir: '/tmp/review-1/out',
      } as RunListRow['reviewWorkspace'],
    }),
    makeRun({
      id: 'run-done-old-park',
      status: 'done',
      park: makePark({ runId: 'run-done-old-park', phase: 'restored' }),
    }),
  ];

  const queueItems: QueueItem[] = [
    makeQueueItem({
      id: 'q-dispatch-2',
      priority: 20,
      createdAt: '2026-12-04T20:10:00.000Z',
      ticketOrPr: 'ACME-202',
    }),
    makeQueueItem({
      id: 'q-restore-1',
      kind: 'restore',
      restoreRunId: 'run-parked-decision',
      restoreTrigger: 'decision-resolved',
      priority: 5,
      createdAt: '2026-12-04T21:25:00.000Z',
      ticketOrPr: 'ACME-101',
    }),
    makeQueueItem({
      id: 'q-dispatch-1',
      priority: 10,
      createdAt: '2026-12-04T20:05:00.000Z',
      ticketOrPr: 'ACME-201',
    }),
    makeQueueItem({
      id: 'q-cancelled',
      status: 'cancelled',
      priority: 1,
      ticketOrPr: 'ACME-999',
    }),
  ];

  const summary = buildSlotMultiplexerSummary({ slots, runs, queueItems, nowMs });

  assert.equal(summary.totalEnabledSlots, 2);
  assert.equal(summary.activeSlots.count, 1);
  assert.equal(summary.activeSlots.items[0]?.slotId, 'slot-mobile-1');
  assert.equal(summary.activeSlots.items[0]?.runId, 'run-active');
  assert.equal(summary.activeSlots.items[0]?.title, 'Fix checkout rounding bug');
  assert.equal(summary.activeSlots.items[0]?.elapsedMs, 15 * 60_000);
  assert.equal(summary.offSlotReviewsCount, 1);

  assert.deepEqual(
    summary.restorePending.map((item) => item.id),
    ['q-restore-1'],
  );
  assert.deepEqual(
    summary.queuedDispatches.map((item) => item.id),
    ['q-dispatch-1', 'q-dispatch-2'],
  );

  assert.equal(summary.parkedRuns.total, 3);
  assert.deepEqual(
    summary.parkedRuns.detachedCiWatch.map((item) => item.runId),
    ['run-parked-ci'],
  );
  assert.equal(summary.parkedRuns.detachedCiWatch[0]?.prNumber, 412);
  assert.equal(
    summary.parkedRuns.detachedCiWatch[0]?.prUrl,
    'https://github.com/acme/repo/pull/412',
  );
  assert.deepEqual(
    summary.parkedRuns.needsDecision.map((item) => item.runId),
    ['run-parked-decision'],
  );
  assert.equal(summary.parkedRuns.needsDecision[0]?.restorePending, true);
  assert.equal(summary.parkedRuns.needsDecision[0]?.restoreTrigger, 'decision-resolved');
  assert.deepEqual(
    summary.parkedRuns.paused.map((item) => item.runId),
    ['run-parked-paused'],
  );
  assert.equal(summary.constrainedMachine, true);
});

test('buildSlotMultiplexerSummary marks constrainedMachine false when active projects have > 2 enabled slots', () => {
  const slots: SlotStatus[] = [
    makeSlot({ slot: 's1', project: 'acme-web', lifecycle: 'busy', agent: 'working' }),
    makeSlot({ slot: 's2', project: 'acme-web', lifecycle: 'ready' }),
    makeSlot({ slot: 's3', project: 'acme-web', lifecycle: 'ready' }),
    makeSlot({ slot: 'm1', project: 'idle-project', lifecycle: 'ready' }),
  ];

  const summary = buildSlotMultiplexerSummary({
    slots,
    runs: [],
    queueItems: [],
    nowMs: Date.parse('2026-12-04T22:00:00.000Z'),
  });

  assert.equal(summary.totalEnabledSlots, 4);
  assert.equal(summary.activeSlots.count, 1);
  assert.equal(summary.constrainedMachine, false);
});

test('buildOvernightDigest summarizes PRs, reviews, decisions, spend, and pressure health within window', () => {
  const nowMs = Date.parse('2026-12-05T08:00:00.000Z');
  const runs: RunListRow[] = [
    makeRun({
      id: 'run-pr-done',
      status: 'done',
      prNumber: 701,
      completedAt: '2026-12-05T04:00:00.000Z',
      updatedAt: '2026-12-05T04:00:00.000Z',
      metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 1.425 },
    }),
    makeRun({
      id: 'run-review-done',
      status: 'done',
      flowType: 'review-pr',
      completedAt: '2026-12-05T05:30:00.000Z',
      updatedAt: '2026-12-05T05:30:00.000Z',
      metrics: { nudgeCount: 0, model: 'gpt-5', runner: 'codex', costEstimate: 0.375 },
    }),
    makeRun({
      id: 'run-failed',
      status: 'failed',
      completedAt: '2026-12-05T03:00:00.000Z',
      updatedAt: '2026-12-05T03:00:00.000Z',
      error: 'Unit test assertion failed',
      metrics: { nudgeCount: 1, model: 'sonnet', runner: 'claude', costEstimate: 0.5 },
    }),
    makeRun({
      id: 'run-parked-gate',
      status: 'human-gating',
      summary: 'Ready to publish PR #702',
      prNumber: 702,
      updatedAt: '2026-12-05T06:15:00.000Z',
      park: makePark({
        runId: 'run-parked-gate',
        restorePending: false,
        parkedAt: '2026-12-05T06:15:00.000Z',
      }),
      metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 0.8 },
    }),
    makeRun({
      id: 'run-too-old',
      status: 'done',
      prNumber: 650,
      createdAt: '2026-12-04T10:00:00.000Z',
      completedAt: '2026-12-04T12:00:00.000Z',
      updatedAt: '2026-12-04T12:00:00.000Z',
      metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 9.99 },
    }),
    makeRun({
      id: 'run-archived',
      status: 'done',
      prNumber: 703,
      archivedAt: '2026-12-05T06:00:00.000Z',
      updatedAt: '2026-12-05T06:00:00.000Z',
      metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 2.0 },
    }),
  ];

  const digest = buildOvernightDigest({ runs, nowMs, windowHours: 14 });

  assert.equal(digest.hasActivity, true);
  assert.equal(digest.windowHours, 14);
  assert.equal(digest.totalRunsCount, 4);
  assert.equal(digest.prsOpenedCount, 2);
  assert.equal(digest.reviewsCompletedCount, 1);
  assert.equal(digest.completedCount, 2);
  assert.equal(digest.failedCount, 1);
  assert.equal(digest.totalRecordedSpendUsd, 3.1);
  assert.equal(digest.pressureEventsCount, 0);
  assert.equal(digest.cleanRunHealth, '0 pressure stalls');
  assert.equal(digest.parkedAwaitingDecision.length, 1);
  assert.equal(digest.parkedAwaitingDecision[0]?.runId, 'run-parked-gate');
  assert.equal(digest.parkedAwaitingDecision[0]?.title, 'Ready to publish PR #702');
});

test('buildOvernightDigest reports empty state and pressure events accurately', () => {
  const nowMs = Date.parse('2026-12-05T08:00:00.000Z');
  const empty = buildOvernightDigest({ runs: [], nowMs });
  assert.equal(empty.hasActivity, false);
  assert.equal(empty.totalRunsCount, 0);
  assert.equal(empty.cleanRunHealth, '0 pressure stalls');

  const withPressure = buildOvernightDigest({
    runs: [
      makeRun({
        id: 'run-oom',
        status: 'failed',
        updatedAt: '2026-12-05T05:00:00.000Z',
        error: 'Memory pressure admission rejected dispatch',
      }),
    ],
    nowMs,
  });
  assert.equal(withPressure.hasActivity, true);
  assert.equal(withPressure.pressureEventsCount, 1);
  assert.equal(withPressure.cleanRunHealth, '1 pressure event');
});
