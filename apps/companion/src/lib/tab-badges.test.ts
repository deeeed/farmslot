import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineParkRecord, RunListRow, SlotStatus } from '@farmslot/protocol';

import { computeTabBadgeCounts, formatTabBadge } from './tab-badges';

function makeSlot(overrides: Partial<SlotStatus> & { slot: string }): SlotStatus {
  return {
    machine: 'laptop-1',
    platform: 'ios',
    project: 'acme-app',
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

function makePark(overrides: Partial<MachineParkRecord> & { runId: string }): MachineParkRecord {
  return {
    version: 1,
    operationId: `op-${overrides.runId}`,
    previewId: `preview-${overrides.runId}`,
    generation: 1,
    machine: 'laptop-1',
    slotId: 'slot-1',
    mode: 'release',
    phase: 'parked',
    prePauseStatus: 'monitoring',
    prePauseCurrentStep: null,
    resourceManifest: {
      capturedAt: '2026-12-05T01:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
    recoveryHandle: null,
    slotDisposition: 'freed',
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: '2026-12-05T01:00:00.000Z',
    updatedAt: '2026-12-05T01:00:00.000Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunListRow> & { id: string }): RunListRow {
  return {
    familyId: overrides.id,
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'acme-app',
    ticketOrPr: 'ACME-1',
    slotId: 'slot-1',
    branch: 'fix/demo',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    createdAt: '2026-12-04T20:00:00.000Z',
    updatedAt: '2026-12-04T20:00:00.000Z',
    ...overrides,
  };
}

test('formatTabBadge hides non-positive counts and caps above 99 at 99+', () => {
  assert.equal(formatTabBadge(0), undefined);
  assert.equal(formatTabBadge(-3), undefined);
  assert.equal(formatTabBadge(Number.NaN), undefined);
  assert.equal(formatTabBadge(Number.POSITIVE_INFINITY), undefined);
  assert.equal(formatTabBadge(1), 1);
  assert.equal(formatTabBadge(42.9), 42);
  assert.equal(formatTabBadge(99), 99);
  assert.equal(formatTabBadge(100), '99+');
  assert.equal(formatTabBadge(250), '99+');
});

test('computeTabBadgeCounts delegates to protocol summary and respects global project/machine filters', () => {
  const slots: SlotStatus[] = [
    makeSlot({ slot: 'slot-1', project: 'acme-app', machine: 'laptop-1' }),
    makeSlot({ slot: 'slot-2', project: 'other-app', machine: 'desktop-2' }),
  ];

  const runs: RunListRow[] = [
    // Active monitoring run on laptop-1 -> review only
    makeRun({ id: 'active-1', status: 'monitoring', project: 'acme-app', slotId: 'slot-1' }),
    // Unarchived failed run on laptop-1 -> visible under Failed, not Running
    makeRun({ id: 'failed-unarchived', status: 'failed', project: 'acme-app', slotId: 'slot-1' }),
    // Archived failed run -> ignored everywhere
    makeRun({
      id: 'failed-archived',
      status: 'failed',
      project: 'acme-app',
      archivedAt: '2026-12-05T01:00:00.000Z',
    }),
    // Done terminal run -> ignored everywhere
    makeRun({ id: 'done-1', status: 'done', project: 'acme-app' }),
    // Parked 0-slot run awaiting decision on laptop-1 -> counts for BOTH review and plan
    makeRun({
      id: 'parked-decision',
      status: 'needs-decision',
      project: 'acme-app',
      slotId: null,
      park: makePark({ runId: 'parked-decision', machine: 'laptop-1' }),
    }),
    // Parked detached CI watch run with restorePending on laptop-1 -> counts for BOTH review and plan
    makeRun({
      id: 'parked-restore',
      status: 'ci-watching',
      project: 'acme-app',
      slotId: null,
      detachedCiWatch: true,
      park: makePark({
        runId: 'parked-restore',
        machine: 'laptop-1',
        detachedCiWatch: true,
        restorePending: true,
      }),
    }),
    // Quiet parked detached CI watch (no decision, no restorePending) -> review only
    makeRun({
      id: 'parked-quiet-ci',
      status: 'ci-watching',
      project: 'acme-app',
      slotId: null,
      detachedCiWatch: true,
      park: makePark({
        runId: 'parked-quiet-ci',
        machine: 'laptop-1',
        detachedCiWatch: true,
      }),
    }),
    // Already restored park metadata -> not parked anymore
    makeRun({
      id: 'restored-1',
      status: 'needs-decision',
      project: 'acme-app',
      slotId: 'slot-1',
      park: makePark({
        runId: 'restored-1',
        machine: 'laptop-1',
        phase: 'restored',
      }),
    }),
    // Another project/machine run -> included unfiltered, excluded when filtered to acme-app + laptop-1
    makeRun({
      id: 'other-parked',
      status: 'needs-decision',
      project: 'other-app',
      slotId: null,
      park: makePark({ runId: 'other-parked', machine: 'desktop-2', slotId: 'slot-2' }),
    }),
  ];

  assert.deepEqual(
    computeTabBadgeCounts({
      runs,
      slots,
      selectedProjects: [],
      selectedMachines: [],
    }),
    {
      reviewBadgeCount: 6,
      planBadgeCount: 3,
    },
  );

  // Project-only filter keeps all 5 acme-app running entries (including parked 0-slot runs) on Review,
  // and the 2 acme-app parked attention/restore runs on Plan.
  assert.deepEqual(
    computeTabBadgeCounts({
      runs,
      slots,
      selectedProjects: ['acme-app'],
      selectedMachines: [],
    }),
    {
      reviewBadgeCount: 5,
      planBadgeCount: 2,
    },
  );

  // Machine filter matches each screen's exact filter contract:
  // - Review (`selectRunList`) counts runs bound to slots on `laptop-1` (2 running on slot-1).
  // - Plan (`filterCompanionPlanInputs` + `buildSlotMultiplexerSummary`) counts parked runs whose
  //   `park.machine` is `laptop-1` (2 runs).
  assert.deepEqual(
    computeTabBadgeCounts({
      runs,
      slots,
      selectedProjects: ['acme-app'],
      selectedMachines: ['laptop-1'],
    }),
    {
      reviewBadgeCount: 2,
      planBadgeCount: 2,
    },
  );

  assert.deepEqual(
    computeTabBadgeCounts({
      runs,
      slots,
      selectedProjects: ['other-app'],
      selectedMachines: ['desktop-2'],
    }),
    {
      reviewBadgeCount: 0,
      planBadgeCount: 1,
    },
  );
});

test('computeTabBadgeCounts returns zeros for an empty run list', () => {
  assert.deepEqual(
    computeTabBadgeCounts({
      runs: [],
      slots: [],
      selectedProjects: [],
      selectedMachines: [],
    }),
    {
      reviewBadgeCount: 0,
      planBadgeCount: 0,
    },
  );
});
