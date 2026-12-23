import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { after, beforeEach, type TestContext } from 'node:test';

import type { QueueItem, ReviewSelection, SlotStatus } from '@farmslot/protocol';

import { isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import { evalSuiteCapUsage, setEvalSuiteCap } from '../evals/suite-cap-store.js';
import { farmslotRoot, setCachedFleetForTests } from '../fleet/state.js';
import { findAffinitySlot } from '../methods/dispatch.js';
import { dispatchQueueAdd } from '../methods/dispatch/queue.js';
import { evalTrialStart } from '../methods/eval.js';
import { StartRefPolicyError } from '../projects/start-ref-policy.js';
import { makeNativeOnly } from '../runners/native-only-runner.test-support.js';
import {
  buildRunRecord,
  createRun,
  deleteRun,
  getAllRuns,
  getRun,
  persistRunNow,
  updateRun,
} from '../runs/store.js';
import { requireNativeProfileOwner } from '../security/native-worker-owner.js';
import { runWithSessionOriginator } from '../security/work-originator.js';

import {
  addItem,
  assertQueueClaimHeld,
  buildQueuePreviewParams,
  cancelGraphQueuedItem,
  claimQueueItem,
  flushPendingBacklogRefusals,
  getPendingBacklogRefusals,
  getQueueSnapshot,
  initDispatchQueue,
  isQueueClaimHeld,
  listItems,
  loadQueue,
  mutateQueueItemForTests,
  persistQueueNow,
  QueueClaimLostError,
  queueRecordOriginator,
  reclaimExpiredClaims,
  releaseQueueClaim,
  removeItem,
  removeQueueItemInternal,
  removeQueueItemInternalNow,
  reorderItems,
  resetDispatchQueueForTests,
  selectPRQueueExecution,
  selectQueueDispatchSlot,
  setQueueDispatchPressureCaptureForTests,
  stampQueueItemRunId,
  stampQueueItemRunIdNow,
  tryDispatchNext,
  updateItem,
} from './dispatch-queue.js';
import { isPinnedPRExecution } from './pr-admission.js';
import { canDispatchQueuedItemToSlot } from './queue-slot-hold.js';

/** Slot-selection fixtures predate pressure admission: admit every machine so
 * the existing scoring/identity assertions stay deterministic. Pressure-hold
 * behavior has its own coverage in methods/dispatch/preview.test.ts. */
const admitAllPressure: NonNullable<
  Parameters<typeof selectQueueDispatchSlot>[2]
>['capturePressure'] = async (machines) =>
  new Map(
    machines.map((machine) => [
      machine,
      {
        outcome: 'admitted' as const,
        machine,
        state: 'green' as const,
        evidence: {
          machine,
          generation: `${machine}|test|1|2026-04-15T00:00:00.000Z`,
          evaluatedAt: '2026-04-15T00:00:00.000Z',
          samples: [],
          consecutiveCriticalSamples: 0,
          requiredConsecutiveCriticalSamples: 3,
          staleAfterMs: 150_000,
          latestSampleAt: '2026-04-15T00:00:00.000Z',
        },
      },
    ]),
  );

function selectSlotAdmitted(
  slots: Parameters<typeof selectQueueDispatchSlot>[0],
  item: Parameters<typeof selectQueueDispatchSlot>[1],
) {
  return selectQueueDispatchSlot(slots, item, { capturePressure: admitAllPressure });
}

// tryDispatchNext reaches selectQueueDispatchSlot internally. Stub the
// capture globally so auto-dispatch tests never touch the live snapshot path.
setQueueDispatchPressureCaptureForTests(admitAllPressure);

// Local t.after hooks run after global afterEach. Drain at the next fixture's
// entry instead, and once at file exit, so those hooks can still remove their rows.
beforeEach(resetDispatchQueueForTests);
after(resetDispatchQueueForTests);

async function cleanupRun(runId: string): Promise<void> {
  if (!getRun(runId)) {
    return;
  }
  updateRun(runId, {
    status: 'done',
    completedAt: new Date().toISOString(),
  });
  await deleteRun(runId);
}

test('buildQueuePreviewParams preserves family/lane/variant identity', () => {
  const item: QueueItem = {
    id: 'queue-1',
    flowType: 'review-pr',
    reviewValidationDepth: 'full-live',
    project: 'farmslot-farm',
    ticketOrPr: 'example-org/example-mobile#42',
    familyId: 'family-1',
    parentRunId: 'parent-1',
    familyRootTicketOrPr: 'PROJ-42',
    lane: 'comparison',
    variant: 'claude',
    mode: 'autonomous',
    domain: 'trading',
    executionTemplateId: 'review-pr/autonomous.extension',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
  };
  assert.deepEqual(buildQueuePreviewParams(item), {
    slotId: undefined,
    project: 'farmslot-farm',
    flowType: 'review-pr',
    reviewValidationDepth: 'full-live',
    ticketOrPr: 'example-org/example-mobile#42',
    familyId: 'family-1',
    lane: 'comparison',
    variant: 'claude',
    mode: 'autonomous',
    domain: 'trading',
    executionTemplateId: 'review-pr/autonomous.extension',
    app: undefined,
    prepareProfile: undefined,
    allowedSlots: undefined,
    targetBranch: undefined,
  });
});

test('buildQueuePreviewParams forwards branch as targetBranch for PR-bound flows', () => {
  const reviewItem: QueueItem = {
    id: 'queue-pr-bound',
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'owner/repo#42',
    branch: 'feat/proj-42',
    priority: 1,
    createdAt: '2026-04-25T00:00:00.000Z',
    status: 'queued',
  };
  assert.equal(buildQueuePreviewParams(reviewItem).targetBranch, 'feat/proj-42');

  // Non-PR flows ignore the branch — they want a clean main slot.
  const bugItem: QueueItem = { ...reviewItem, id: 'queue-bug', flowType: 'fix-bug' };
  assert.equal(buildQueuePreviewParams(bugItem).targetBranch, undefined);

  // Missing branch on a PR flow stays undefined rather than accidentally
  // bonusing the first empty-branch slot.
  const reviewNoBranch: QueueItem = { ...reviewItem, id: 'queue-no-branch', branch: null };
  assert.equal(buildQueuePreviewParams(reviewNoBranch).targetBranch, undefined);
});

test('addItem rejects an explicit empty allowedSlots list', () => {
  assert.throws(
    () =>
      addItem(
        {
          flowType: 'fix-bug',
          project: 'farmslot-farm',
          ticketOrPr: 'PROJ-1',
          allowedSlots: [],
        },
        { kind: 'system' },
      ),
    /active slot filters resolved to no matching slots/,
  );
});

test('addItem preserves interactive dev policy fields for auto-dispatch', () => {
  const item = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'Sketch a flexible dev launch flow',
      mode: 'interactive',
      devInteractiveProfile: 'reviewed',
      initialContext: 'Sketch a flexible dev launch flow',
      devChecklist: ['Confirm desired branch', 'Validate completion path'],
    },
    { kind: 'system' },
  );
  try {
    assert.equal(item.mode, 'interactive');
    assert.equal(item.devInteractiveProfile, 'reviewed');
    assert.equal(item.initialContext, 'Sketch a flexible dev launch flow');
    assert.deepEqual(item.devChecklist, ['Confirm desired branch', 'Validate completion path']);
  } finally {
    removeItem(item.id);
  }
});

test('native queue admission refuses a runner with no native mode before it is queued', () => {
  const oldOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'native-queue-owner';
  try {
    assert.throws(
      () =>
        addItem(
          {
            flowType: 'dev',
            project: 'farmslot-farm',
            ticketOrPr: 'NATIVE-QUEUE-SCRIPTED',
            transport: 'native',
            runner: 'scripted',
          },
          { kind: 'principal', principalId: 'native-queue-owner' },
        ),
      /Runner has no native transport: scripted/,
    );
  } finally {
    if (oldOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = oldOwner;
  }
});

test('native queue admission binds profile ownership and preserves transport on disk', async () => {
  const oldOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'native-queue-owner';
  let id: string | undefined;
  try {
    const params = {
      flowType: 'dev' as const,
      project: 'farmslot-farm',
      ticketOrPr: 'NATIVE-QUEUE-1',
      transport: 'native' as const,
      skipPrepare: true,
      nativeProfile: {
        executionNodeId: 'local',
        runner: 'claude',
        profileId: 'work',
        accountContextId: '00000000-0000-4000-8000-000000000001',
      },
    };
    assert.throws(
      () => addItem(params, { kind: 'system' }),
      /own the configured native runner profile/,
    );
    assert.throws(
      () => addItem(params, { kind: 'principal', principalId: 'other' }),
      /own the configured native runner profile/,
    );
    const item = addItem(params, { kind: 'principal', principalId: 'native-queue-owner' });
    id = item.id;
    await persistQueueNow();
    await loadQueue();
    const saved = listItems().find((entry) => entry.id === id)!;
    assert.equal(saved.transport, 'native');
    assert.equal(saved.skipPrepare, true);
    assert.deepEqual(saved.nativeProfile, params.nativeProfile);
    assert.equal(saved.runner, params.nativeProfile.runner);
    assert.equal(JSON.stringify(saved).includes('native-queue-owner'), false);
    assert.deepEqual(getQueueSnapshot().find((entry) => entry.id === id)?.originator, {
      kind: 'principal',
      principalId: 'native-queue-owner',
    });
  } finally {
    if (id) removeItem(id);
    if (oldOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = oldOwner;
  }
});

test('addItem carries waitPolicy through to the run the queue item creates', async () => {
  const item = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'MANUAL-000111',
      waitPolicy: 'minimize',
    },
    { kind: 'system' },
  );
  try {
    assert.equal(item.waitPolicy, 'minimize');
    // The dispatcher copies the queue item's dispatch settings onto the run.
    const run = createRun({
      flowType: item.flowType,
      mode: 'autonomous',
      project: item.project,
      ticketOrPr: item.ticketOrPr,
      waitPolicy: item.waitPolicy,
    });
    try {
      assert.equal(run.waitPolicy, 'minimize');
    } finally {
      await cleanupRun(run.id);
    }
  } finally {
    removeItem(item.id);
  }
});

test('addItem preserves eval-cell metadata for queued matrix dispatch', () => {
  const item = addItem(
    {
      queueKind: 'eval-cell',
      label: 'case one / candidate a',
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'EVAL-CASE-1',
      lane: 'comparison',
      variant: 'candidate-a',
      completionPolicy: 'artifact-only',
      evalCell: {
        capGroupId: 'suite-cap-1',
        suiteId: 'dataset-1',
        cellId: 'case-1:candidate-a',
        caseSelectionId: 'case-1',
        candidateId: 'candidate-a',
        candidateLabel: 'Candidate A',
        experimentId: 'experiment-1',
        experimentKey: 'experiment-key-1',
        experimentManifestPath: '/tmp/eval/experiment-manifest.json',
        trialId: 'cell-case-1-candidate-a',
        trialStartParams: {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/eval/experiment-manifest.json',
          axes: {},
        },
      },
    },
    { kind: 'system' },
  );
  try {
    assert.equal(item.queueKind, 'eval-cell');
    assert.equal(item.label, 'case one / candidate a');
    assert.equal(item.evalCell?.capGroupId, 'suite-cap-1');
    assert.equal(item.evalCell?.trialId, 'cell-case-1-candidate-a');
    assert.equal(item.completionPolicy, 'artifact-only');
  } finally {
    removeItem(item.id);
  }
});

test('reorderItems rewrites queue priorities and listItems returns reordered ids', () => {
  const first = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queue-1',
      priority: 10,
    },
    { kind: 'system' },
  );
  const second = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queue-2',
      priority: 20,
    },
    { kind: 'system' },
  );
  try {
    const reordered = reorderItems([second.id, first.id], { kind: 'system' });
    assert.deepEqual(
      reordered
        .filter((item) => item.id === first.id || item.id === second.id)
        .map((item) => item.id),
      [second.id, first.id],
    );
    assert.deepEqual(
      listItems()
        .filter((item) => item.id === first.id || item.id === second.id)
        .map((item) => item.id),
      [second.id, first.id],
    );
  } finally {
    removeItem(first.id);
    removeItem(second.id);
  }
});

test('reorderItems preserves omitted queued item positions when reordering a subset', () => {
  const first = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queue-partial-1',
      priority: 10,
    },
    { kind: 'system' },
  );
  const second = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queue-partial-2',
      priority: 20,
    },
    { kind: 'system' },
  );
  const third = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queue-partial-3',
      priority: 30,
    },
    { kind: 'system' },
  );
  try {
    const reordered = reorderItems([third.id, second.id], { kind: 'system' });
    assert.deepEqual(
      reordered
        .filter((item) => item.id === first.id || item.id === second.id || item.id === third.id)
        .map((item) => item.id),
      [first.id, third.id, second.id],
    );
  } finally {
    removeItem(first.id);
    removeItem(second.id);
    removeItem(third.id);
  }
});

test('updateItem allows pending slot reassignment but rejects dispatching items', () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queue-update',
      priority: 10,
    },
    { kind: 'system' },
  );
  try {
    const updated = updateItem(
      {
        itemId: item.id,
        allowedSlots: ['slot-a', 'slot-b'],
        priority: 5,
      },
      { kind: 'system' },
    );
    assert.deepEqual(updated.allowedSlots, ['slot-a', 'slot-b']);
    assert.equal(updated.priority, 5);
    mutateQueueItemForTests(item.id, (record) => {
      record.status = 'dispatching';
    });
    assert.throws(
      () => updateItem({ itemId: item.id, allowedSlots: ['slot-c'] }, { kind: 'system' }),
      /item is dispatching/,
    );
  } finally {
    removeItem(item.id);
  }
});

test('evalSuiteCapUsage counts active runs and dispatching eval queue cells', async (t) => {
  const capGroupId = 'suite-cap-usage';
  await setEvalSuiteCap(capGroupId, 2, 'dataset-cap-usage');
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'EVAL-CAP',
    engineState: {
      evalExperiment: {
        capGroupId,
        suiteId: 'dataset-cap-usage',
        experimentId: 'experiment-cap',
        experimentKey: 'experiment-cap-key',
        experimentManifestPath: '/tmp/eval/manifest.json',
        packagePath: '/tmp/eval/package.json',
        candidateStrategyFingerprint: 'fingerprint-cap',
        trialId: 'trial-cap-1',
      },
    },
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, { status: 'monitoring' });
  const item = addItem(
    {
      queueKind: 'eval-cell',
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'EVAL-CAP-2',
      evalCell: {
        capGroupId,
        suiteId: 'dataset-cap-usage',
        cellId: 'case-cap:candidate-cap',
        experimentId: 'experiment-cap',
        experimentManifestPath: '/tmp/eval/manifest.json',
        trialId: 'cell-cap-2',
        trialStartParams: {
          project: 'farmslot-farm',
          experimentManifestPath: '/tmp/eval/manifest.json',
          axes: {},
        },
      },
    },
    { kind: 'system' },
  );
  try {
    mutateQueueItemForTests(item.id, (record) => {
      record.status = 'dispatching';
    });
    const usage = evalSuiteCapUsage(capGroupId, getQueueSnapshot());
    assert.equal(usage.cap, 2);
    assert.equal(usage.active, 1);
    assert.equal(usage.dispatching, 1);
    assert.equal(usage.queued, 0);
  } finally {
    removeItem(item.id);
  }
});

test('addItem persists valid startRef only after shared comparison policy passes', () => {
  const item = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-1',
      familyId: 'family-start-ref',
      lane: 'comparison',
      variant: 'candidate-start-ref',
      completionPolicy: 'artifact-only',
      startRef: 'main',
    },
    { kind: 'system' },
  );
  try {
    assert.deepEqual(item.startRef, {
      requestedRef: 'main',
      source: { kind: 'manual' },
    });
  } finally {
    removeItem(item.id);
  }
});

test('addItem rejects direct prior-run startRef provenance', async (t) => {
  const baseline = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-1-prior-run',
  });
  t.after(() => cleanupRun(baseline.id));

  assert.throws(
    () =>
      addItem(
        {
          flowType: 'dev',
          project: baseline.project,
          ticketOrPr: baseline.ticketOrPr,
          familyId: baseline.familyId,
          parentRunId: baseline.id,
          lane: 'comparison',
          variant: 'candidate-start-ref',
          completionPolicy: 'artifact-only',
          startRef: 'main',
          startRefSource: { kind: 'prior-run', runId: baseline.id },
        } as any,
        { kind: 'system' },
      ),
    /eval\.experiment\.create \+ eval\.trial\.start/,
  );
});

test('addItem rejects invalid startRef policy before queue persistence', () => {
  assert.throws(
    () =>
      addItem(
        {
          flowType: 'review-pr',
          project: 'farmslot-farm',
          ticketOrPr: 'PROJ-1',
          lane: 'comparison',
          variant: 'candidate-start-ref',
          completionPolicy: 'artifact-only',
          startRef: 'main',
        },
        { kind: 'system' },
      ),
    /dev\/fix-bug/,
  );
  assert.throws(
    () =>
      addItem(
        {
          flowType: 'dev',
          project: 'farmslot-farm',
          ticketOrPr: 'PROJ-1',
          lane: 'comparison',
          completionPolicy: 'artifact-only',
          startRef: 'main',
        },
        { kind: 'system' },
      ),
    /explicit variant/,
  );
});

test('queue preview params can drive family-aware comparison affinity', () => {
  const item: QueueItem = {
    id: 'queue-2',
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'example-org/example-mobile#42',
    familyId: 'family-2',
    parentRunId: null,
    familyRootTicketOrPr: 'PROJ-42',
    lane: 'comparison',
    variant: 'codex',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
  };
  const preview = buildQueuePreviewParams(item);
  const slot = {
    slot: 'held-slot',
    machine: 'demo',
    platform: 'cli',
    project: 'farmslot-farm',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
    branch: 'review/example-org-example-mobile-42-codex',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'held',
    phase: 'ci-watch',
    warm: false,
    taskId: null,
    taskFile: null,
    currentRunId: 'old-run',
    currentFlowType: 'review-pr',
    currentTicketOrPr: 'example-org/example-mobile#42',
    currentMode: 'interactive',
    currentFamilyId: 'family-2',
    currentLane: 'comparison',
    currentVariant: 'codex',
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  } as any;
  assert.equal(
    findAffinitySlot([slot], preview.project, preview.ticketOrPr, {
      familyId: preview.familyId,
      lane: preview.lane,
      variant: preview.variant,
    })?.slot,
    'held-slot',
  );
});

test('selectQueueDispatchSlot prefers identity-matching held comparison slot', async () => {
  const item: QueueItem = {
    id: 'queue-3',
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'example-org/example-mobile#42',
    familyId: 'family-3',
    parentRunId: null,
    familyRootTicketOrPr: 'PROJ-42',
    lane: 'comparison',
    variant: 'claude',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
    prepareProfile: 'sandbox',
  };
  const slots: SlotStatus[] = [
    {
      slot: 'ready-slot',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'main',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'ready',
      phase: null,
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: null,
      currentFlowType: null,
      currentTicketOrPr: null,
      currentMode: null,
      currentFamilyId: null,
      currentLane: null,
      currentVariant: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'claude',
      model: 'sonnet',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
    {
      slot: 'held-slot',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'review/example-org-example-mobile-42-claude',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'held',
      phase: 'ci-watch',
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: 'old-run',
      currentFlowType: 'review-pr',
      currentTicketOrPr: 'example-org/example-mobile#42',
      currentMode: 'interactive',
      currentFamilyId: 'family-3',
      currentLane: 'comparison',
      currentVariant: 'claude',
      dispatchedAt: null,
      completedAt: null,
      runner: 'codex',
      model: 'gpt-5.5',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
  ];
  assert.equal(await selectSlotAdmitted(slots, item), 'held-slot');
});

test('selectQueueDispatchSlot avoids mismatched held comparison slot and falls back to ready slot', async () => {
  const item: QueueItem = {
    id: 'queue-4',
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'example-org/example-mobile#42',
    familyId: 'family-4',
    parentRunId: null,
    familyRootTicketOrPr: 'PROJ-42',
    lane: 'comparison',
    variant: 'codex',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
    prepareProfile: 'sandbox',
  };
  const slots: SlotStatus[] = [
    {
      slot: 'ready-slot',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'main',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'ready',
      phase: null,
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: null,
      currentFlowType: null,
      currentTicketOrPr: null,
      currentMode: null,
      currentFamilyId: null,
      currentLane: null,
      currentVariant: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'claude',
      model: 'sonnet',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
    {
      slot: 'held-mismatch',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'review/example-org-example-mobile-42-claude',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'held',
      phase: 'ci-watch',
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: 'old-run',
      currentFlowType: 'review-pr',
      currentTicketOrPr: 'example-org/example-mobile#42',
      currentMode: 'interactive',
      currentFamilyId: 'family-other',
      currentLane: 'comparison',
      currentVariant: 'claude',
      dispatchedAt: null,
      completedAt: null,
      runner: 'codex',
      model: 'gpt-5.5',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
  ];
  assert.equal(await selectSlotAdmitted(slots, item), 'ready-slot');
});

function plainCliSlot(slotId: string): SlotStatus {
  return {
    slot: slotId,
    machine: 'demo',
    platform: 'cli',
    project: 'farmslot-farm',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    currentRunId: null,
    currentFlowType: null,
    currentTicketOrPr: null,
    currentMode: null,
    currentFamilyId: null,
    currentLane: null,
    currentVariant: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  };
}

test('selectQueueDispatchSlot never stamps profileFit onto unset prepareProfile', async () => {
  const item: QueueItem = {
    id: 'queue-no-stamp',
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'Command Center companion gateway task that exposes inventory',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
    ticketData: {
      source: 'manual',
      title: 'Command Center inventory tables',
      description: 'UI that exposes inventory and companion pairing on gateway reconnect.',
      acceptanceCriteria: ['Tables render'],
      affectedArea: 'command-center',
      stepsToReproduce: [],
      screenshots: [],
      labels: ['command-center'],
    },
  };
  const slots = [plainCliSlot('plain-cli')];

  assert.equal(item.prepareProfile, undefined);
  assert.equal(await selectSlotAdmitted(slots, item), 'plain-cli');
  assert.equal(item.prepareProfile, undefined);
});

test('selectQueueDispatchSlot ignores exposes false-positive companion tokens when prepare unset', async () => {
  // "exposes" contains substring "expo" — old profile-fit stamp forced sandbox-companion.
  const item: QueueItem = {
    id: 'queue-exposes',
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'MANUAL-000074',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
    ticketData: {
      source: 'manual',
      title: 'Command Center inventory tables',
      description: 'The runs page exposes inventory tables in Command Center.',
      acceptanceCriteria: ['Table exposes columns'],
      affectedArea: 'command-center',
      stepsToReproduce: [],
      screenshots: [],
      labels: ['command-center'],
    },
  };
  const slots = [plainCliSlot('mini-ff-2')];

  assert.equal(await selectSlotAdmitted(slots, item), 'mini-ff-2');
  assert.equal(item.prepareProfile, undefined);
});

test('selectQueueDispatchSlot preserves explicit sandbox prepareProfile despite companion ticket tokens', async () => {
  const item: QueueItem = {
    id: 'queue-explicit-sandbox',
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'companion mobile simulator pairing gateway task',
    prepareProfile: 'sandbox',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
    ticketData: {
      source: 'manual',
      title: 'Companion pairing on mobile simulator',
      description: 'apps/companion expo metro pairing with gateway',
      acceptanceCriteria: ['Companion shows connected'],
      affectedArea: 'mobile companion',
      stepsToReproduce: [],
      screenshots: [],
      labels: ['companion'],
    },
  };
  const slots = [plainCliSlot('plain-cli')];

  assert.equal(await selectSlotAdmitted(slots, item), 'plain-cli');
  assert.equal(item.prepareProfile, 'sandbox');
});

test('selectQueueDispatchSlot still gates explicit sandbox-companion to simulator resources', async () => {
  const item: QueueItem = {
    id: 'queue-explicit-companion',
    flowType: 'pr-complete',
    project: 'farmslot-farm',
    ticketOrPr: 'companion gateway task',
    prepareProfile: 'sandbox-companion',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
  };
  const slots = [plainCliSlot('plain-cli')];

  await assert.rejects(
    () => selectSlotAdmitted(slots, item),
    /No free slots for project farmslot-farm have resources required by prepare profile sandbox-companion/,
  );
  assert.equal(item.prepareProfile, 'sandbox-companion');
});

test('selectQueueDispatchSlot does not defer bare GitHub refs when prepare is unset', async () => {
  const item: QueueItem = {
    id: 'queue-metadata-miss',
    flowType: 'pr-complete',
    project: 'farmslot-farm',
    ticketOrPr: 'example-org/example-mobile#424242',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
  };
  const slots = [plainCliSlot('plain-cli')];

  // Profile-fit no longer drives queue selection, so missing ticket metadata is not a stall.
  assert.equal(await selectSlotAdmitted(slots, item), 'plain-cli');
  assert.equal(item.prepareProfile, undefined);
});

test('selectQueueDispatchSlot does not defer non-farmslot queues on unavailable metadata', async () => {
  const item: QueueItem = {
    id: 'queue-other-project',
    flowType: 'pr-complete',
    project: 'metamask-mobile-farm',
    ticketOrPr: 'example-org/example-mobile#424242',
    priority: 1,
    createdAt: '2026-04-15T00:00:00.000Z',
    status: 'queued',
  };
  const slots: SlotStatus[] = [
    {
      slot: 'mm-cli',
      machine: 'demo',
      platform: 'cli',
      project: 'metamask-mobile-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'main',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'ready',
      phase: null,
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: null,
      currentFlowType: null,
      currentTicketOrPr: null,
      currentMode: null,
      currentFamilyId: null,
      currentLane: null,
      currentVariant: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'claude',
      model: 'sonnet',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
  ];

  assert.equal(await selectSlotAdmitted(slots, item), 'mm-cli');
});

test('selectQueueDispatchSlot spreads launch candidates away from active siblings when possible', async () => {
  const activeSibling = createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-launch-spread',
    slotId: 'slot-a',
    launchGroupId: 'launch-group-1',
    launchPlanId: 'launch-plan-1',
    launchCandidateId: 'baseline',
    launchSlotPolicy: 'exact',
  });
  const slots = [
    {
      slot: 'slot-a',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'main',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'ready',
      phase: null,
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: null,
      currentFlowType: null,
      currentTicketOrPr: null,
      currentMode: null,
      currentFamilyId: null,
      currentLane: null,
      currentVariant: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'claude',
      model: 'sonnet',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
    {
      slot: 'slot-b',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'main',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'ready',
      phase: null,
      warm: false,
      taskId: null,
      taskFile: null,
      currentRunId: null,
      currentFlowType: null,
      currentTicketOrPr: null,
      currentMode: null,
      currentFamilyId: null,
      currentLane: null,
      currentVariant: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'claude',
      model: 'sonnet',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
  ] as SlotStatus[];
  const item: QueueItem = {
    id: 'queue-launch-spread',
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-launch-spread',
    launchGroupId: 'launch-group-1',
    launchSlotPolicy: 'spread',
    allowedSlots: ['slot-a', 'slot-b'],
    priority: 1,
    createdAt: '2026-06-30T00:00:00.000Z',
    status: 'queued',
  };

  try {
    assert.equal(await selectSlotAdmitted(slots, item), 'slot-b');
    assert.equal(
      await selectQueueDispatchSlot(slots, { ...item, allowedSlots: ['slot-a'] }),
      'slot-a',
    );
  } finally {
    await cleanupRun(activeSibling.id);
  }
});

test('canDispatchQueuedItemToSlot accepts held affinity slots but rejects working slots', () => {
  assert.equal(
    canDispatchQueuedItemToSlot({
      slot: 'held-slot',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'feature',
      agent: 'idle',
      enabled: true,
      dispatchable: true,
      lifecycle: 'held',
      phase: 'ci-watch',
      warm: false,
      taskId: null,
      taskFile: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'codex',
      model: 'gpt-5.5',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    } as any),
    true,
  );
  assert.equal(
    canDispatchQueuedItemToSlot({
      slot: 'busy-slot',
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
      branch: 'feature',
      agent: 'working',
      enabled: true,
      dispatchable: true,
      lifecycle: 'held',
      phase: 'ci-watch',
      warm: false,
      taskId: null,
      taskFile: null,
      dispatchedAt: null,
      completedAt: null,
      runner: 'codex',
      model: 'gpt-5.5',
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    } as any),
    false,
  );
});

test('addItem preserves selected worker template version for queue parity', () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-4242',
      taskTemplate: { fileName: 'fix-bug-v2.md', variant: 'v2' },
    },
    { kind: 'system' },
  );
  try {
    assert.deepEqual(item.taskTemplate, { fileName: 'fix-bug-v2.md', variant: 'v2' });
  } finally {
    removeItem(item.id);
  }
});

test('tryDispatchNext skips queue items removed while fleet status is loading', async () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-dispatch-race',
      allowedSlots: ['race-slot'],
    },
    { kind: 'system' },
  );
  let createdRuns = 0;
  initDispatchQueue(
    () => {},
    async (_item, claim) => {
      assertQueueClaimHeld(claim, 'test-create');
      createdRuns += 1;
    },
  );
  setCachedFleetForTests({
    checkedAt: '2026-07-02T00:00:00.000Z',
    slots: [
      {
        slot: 'race-slot',
        machine: 'demo',
        platform: 'cli',
        project: 'farmslot-farm',
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
        branch: 'main',
        agent: 'idle',
        enabled: true,
        dispatchable: true,
        lifecycle: 'ready',
        phase: null,
        warm: false,
        taskId: null,
        taskFile: null,
        currentRunId: null,
        currentFlowType: null,
        currentTicketOrPr: null,
        currentMode: null,
        currentFamilyId: null,
        currentLane: null,
        currentVariant: null,
        dispatchedAt: null,
        completedAt: null,
        runner: null,
        model: null,
        deviceName: null,
        taskPhase: null,
        taskStepProgress: null,
      },
    ],
    summary: {
      total: 1,
      ready: 1,
      busy: 0,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  });

  const dispatch = tryDispatchNext();
  removeItem(item.id);
  await dispatch;

  assert.equal(createdRuns, 0);
  assert.equal(
    getQueueSnapshot().some((candidate) => candidate.id === item.id),
    false,
  );
});

// ─── Exclusive claim protocol (MANUAL-000053) ───

const readyFleetSlot = (slotId: string) =>
  ({
    checkedAt: '2026-07-02T00:00:00.000Z',
    slots: [
      {
        slot: slotId,
        machine: 'demo',
        platform: 'cli',
        project: 'farmslot-farm',
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
        branch: 'main',
        agent: 'idle',
        enabled: true,
        dispatchable: true,
        lifecycle: 'ready',
        phase: null,
        warm: false,
        taskId: null,
        taskFile: null,
        currentRunId: null,
        currentFlowType: null,
        currentTicketOrPr: null,
        currentMode: null,
        currentFamilyId: null,
        currentLane: null,
        currentVariant: null,
        dispatchedAt: null,
        completedAt: null,
        runner: null,
        model: null,
        deviceName: null,
        taskPhase: null,
        taskStepProgress: null,
      },
    ],
    summary: {
      total: 1,
      ready: 1,
      busy: 0,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  }) as const;

test('unknown eval params cancel the queued cell permanently and later cells dispatch', async () => {
  const trialParams = {
    project: 'farmslot-farm',
    experimentManifestPath: '/tmp/missing-eval-manifest.json',
    axes: {},
  };
  const enqueue = (trialId: string, unknown: Record<string, unknown> = {}) =>
    addItem(
      {
        queueKind: 'eval-cell',
        flowType: 'fix-bug',
        project: trialParams.project,
        ticketOrPr: trialId,
        autoDispatch: false,
        allowedSlots: ['eval-queue-slot'],
        evalCell: {
          capGroupId: 'unknown-params-cap',
          experimentId: 'unknown-params-experiment',
          cellId: trialId,
          experimentManifestPath: trialParams.experimentManifestPath,
          trialId,
          trialStartParams: { ...trialParams, ...unknown },
        },
      },
      { kind: 'system' },
    );
  const invalid = enqueue('invalid-cell', { reveiw: false });
  const later = enqueue('later-cell');
  const attempted: string[] = [];
  initDispatchQueue(
    () => {},
    async (item, claim) => {
      assertQueueClaimHeld(claim, 'test-eval-start');
      attempted.push(item.id);
      if (item.id === invalid.id)
        await evalTrialStart({ ...trialParams, ...item.evalCell!.trialStartParams }, () => {});
    },
  );
  const fleet = readyFleetSlot('eval-queue-slot');
  setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });

  await tryDispatchNext();
  assert.equal(getQueueSnapshot().find((item) => item.id === invalid.id)?.status, 'cancelled');
  assert.equal(
    listItems().some((item) => item.id === invalid.id),
    false,
  );

  await tryDispatchNext();
  await tryDispatchNext();
  assert.deepEqual(attempted, [invalid.id, later.id]);
  assert.equal(
    getQueueSnapshot().some((item) => item.id === later.id),
    false,
  );
});

test('an eval cell with unverified native coverage waits aside while later rows dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const enqueue = (ticketOrPr: string, priority: number) =>
    addItem(
      {
        flowType: 'fix-bug',
        project: 'farmslot-farm',
        ticketOrPr,
        priority,
        autoDispatch: false,
        allowedSlots: ['coverage-slot'],
      },
      { kind: 'system' },
    );
  const cell = enqueue('COVERAGE-CELL', 1);
  const second = enqueue('COVERAGE-SECOND', 2);
  const later = enqueue('COVERAGE-LATER', 3);
  const attempted: string[] = [];
  initDispatchQueue(
    () => {},
    async (item) => {
      attempted.push(item.id);
      if (item.id === later.id || attempted.length > 3) return;
      // A slow probe: by the time the second cell is refused, the first one's hold has ended.
      if (item.id === second.id) t.mock.timers.tick(5 * 60_000);
      throw new GatewayMethodError('NATIVE_COVERAGE_UNVERIFIED', 'alpha is not logged in');
    },
  );
  const fleet = readyFleetSlot('coverage-slot');
  setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });

  await tryDispatchNext();
  const held = getQueueSnapshot().find((item) => item.id === cell.id);
  assert.equal(held?.status, 'queued');
  assert.equal(held?.waitingReason, 'alpha is not logged in');
  await tryDispatchNext();
  await tryDispatchNext();
  assert.deepEqual(attempted, [cell.id, second.id, later.id], 'a retry never overtakes a new row');

  await tryDispatchNext();
  await tryDispatchNext();
  assert.deepEqual(attempted.slice(3), [cell.id], 'the second cell is still held');
  t.mock.timers.tick(5 * 60_000);
  // The tick may start a pass before it ends the hold.
  await tryDispatchNext();
  await tryDispatchNext();
  assert.deepEqual(attempted.slice(3), [cell.id, second.id]);
});

test('a direct row with no native build is cancelled once and the next row dispatches', async () => {
  for (const code of ['NATIVE_BUILD_MISSING', 'NATIVE_COVERAGE_UNAVAILABLE']) {
    const enqueue = (ticketOrPr: string, priority: number) =>
      addItem(
        {
          flowType: 'fix-bug',
          project: 'farmslot-farm',
          ticketOrPr,
          priority,
          autoDispatch: false,
          allowedSlots: ['uncovered-slot'],
        },
        { kind: 'system' },
      );
    const uncovered = enqueue(`${code}-UNCOVERED`, 1);
    const later = enqueue(`${code}-LATER`, 2);
    const attempted: string[] = [];
    initDispatchQueue(
      () => {},
      async (item) => {
        attempted.push(item.id);
        if (item.id === uncovered.id) throw new GatewayMethodError(code, 'no native build');
      },
    );
    const fleet = readyFleetSlot('uncovered-slot');
    setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });
    await tryDispatchNext();
    await tryDispatchNext();
    assert.deepEqual(attempted, [uncovered.id, later.id]);
    const row = getQueueSnapshot().find((item) => item.id === uncovered.id);
    assert.equal(row?.status, 'cancelled');
    assert.equal(row?.waitingReason, 'no native build');
  }
});

test('claimQueueItem records exclusive holder and rejects a second claimer', () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-exclusive',
    },
    { kind: 'system' },
  );
  try {
    const claimA = claimQueueItem(item.id, 'holder-a');
    assert.ok(claimA);
    assert.equal(claimA.holderId, 'holder-a');
    assert.equal(claimA.epoch, 1);
    const claimed = getQueueSnapshot().find((record) => record.id === item.id);
    assert.equal(claimed?.status, 'dispatching');
    assert.equal(claimed?.claimHolder, 'holder-a');
    assert.equal(claimed?.claimEpoch, 1);
    assert.ok(claimed?.claimExpiresAt);
    assert.equal(isQueueClaimHeld(claimA), true);

    const claimB = claimQueueItem(item.id, 'holder-b');
    assert.equal(claimB, null, 'second claimer must not steal a held claim');
    assert.equal(isQueueClaimHeld(claimA), true);
  } finally {
    if (getQueueSnapshot().some((q) => q.id === item.id)) {
      removeQueueItemInternal(item.id, 'test-cleanup');
    }
  }
});

test('isQueueClaimHeld is false after revoke/remove and after expiry', () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-revoke',
    },
    { kind: 'system' },
  );
  const claim = claimQueueItem(item.id, 'holder-revoke', { ttlMs: 60_000 });
  assert.ok(claim);
  removeQueueItemInternal(item.id, 'test-revoke');
  assert.equal(isQueueClaimHeld(claim), false);

  const item2 = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-expire',
    },
    { kind: 'system' },
  );
  try {
    const short = claimQueueItem(item2.id, 'holder-expire', { ttlMs: 1 });
    assert.ok(short);
    // Force expiry without waiting on a timer.
    assert.equal(isQueueClaimHeld(short, Date.parse(short.expiresAt) + 1), false);
    assert.equal(isQueueClaimHeld(short, Date.parse(short.expiresAt) - 1), true);
  } finally {
    if (getQueueSnapshot().some((q) => q.id === item2.id)) {
      removeQueueItemInternal(item2.id, 'test-cleanup');
    }
  }
});

test('cancelGraphQueuedItem commits dependent with removal and restores on dependent failure', async () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-atomic',
      workGraphId: 'wg_atomic',
      workNodeId: 'wn_atomic',
    },
    { kind: 'system' },
  );
  let dependentRan = false;
  const cancelled = await cancelGraphQueuedItem({
    workGraphId: 'wg_atomic',
    workNodeId: 'wn_atomic',
    reason: 'test-atomic-ok',
    commitDependent: async () => {
      dependentRan = true;
    },
  });
  assert.equal(cancelled, true);
  assert.equal(dependentRan, true);
  assert.equal(
    getQueueSnapshot().some((q) => q.id === item.id),
    false,
  );

  const item2 = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-atomic-fail',
      workGraphId: 'wg_atomic_fail',
      workNodeId: 'wn_atomic_fail',
    },
    { kind: 'system' },
  );
  await assert.rejects(
    () =>
      cancelGraphQueuedItem({
        workGraphId: 'wg_atomic_fail',
        workNodeId: 'wn_atomic_fail',
        reason: 'test-atomic-fail',
        commitDependent: async () => {
          throw new Error('dependent failed');
        },
      }),
    /dependent failed/,
  );
  assert.ok(
    getQueueSnapshot().some((q) => q.id === item2.id && q.status === 'queued'),
    'row restored when dependent fails',
  );
  removeItem(item2.id);
});

test('cancelGraphQueuedItem revokes a claimed dispatching row', async () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-cancel-dispatching',
      workGraphId: 'wg_cancel_claim',
      workNodeId: 'wn_cancel_claim',
    },
    { kind: 'system' },
  );
  const claim = claimQueueItem(item.id, 'holder-cancel');
  assert.ok(claim);
  assert.equal(getQueueSnapshot().find((record) => record.id === item.id)?.status, 'dispatching');

  const cancelled = await cancelGraphQueuedItem({
    workGraphId: 'wg_cancel_claim',
    workNodeId: 'wn_cancel_claim',
    reason: 'test-cancel-claimed',
  });
  assert.equal(cancelled, true);
  assert.equal(isQueueClaimHeld(claim), false);
  assert.equal(
    getQueueSnapshot().some((q) => q.id === item.id),
    false,
  );
});

test('a dispatcher holding a revoked claim creates no Run', async () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-revoked-no-run',
      allowedSlots: ['claim-slot'],
      workGraphId: 'wg_revoked',
      workNodeId: 'wn_revoked',
    },
    { kind: 'system' },
  );
  let createdRuns = 0;
  initDispatchQueue(
    () => {},
    async (_item, claim) => {
      assertQueueClaimHeld(claim, 'test-create');
      createdRuns += 1;
    },
  );

  // Claim, then concurrent reclaim revokes before createRun re-validation.
  const claim = claimQueueItem(item.id, 'holder-revoked');
  assert.ok(claim);
  await cancelGraphQueuedItem({
    workGraphId: 'wg_revoked',
    workNodeId: 'wn_revoked',
    reason: 'reclaim-wins',
  });
  assert.throws(() => assertQueueClaimHeld(claim, 'test'), QueueClaimLostError);
  assert.equal(createdRuns, 0, 'revoked claim must not create a Run');
  assert.equal(isQueueClaimHeld(claim), false);

  // Integration: pre-claim then revoke so tryDispatchNext cannot create.
  const item2 = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-revoked-dispatch',
      allowedSlots: ['claim-slot'],
      workGraphId: 'wg_revoked2',
      workNodeId: 'wn_revoked2',
    },
    { kind: 'system' },
  );
  createdRuns = 0;
  setCachedFleetForTests(readyFleetSlot('claim-slot') as any);

  const preClaim = claimQueueItem(item2.id, 'pre-holder');
  assert.ok(preClaim);
  removeQueueItemInternal(item2.id, 'revoke-pre-claim');
  assert.equal(isQueueClaimHeld(preClaim), false);
  await tryDispatchNext();
  assert.equal(createdRuns, 0);
});

test(
  'concurrent reclaim and dispatch against one row creates exactly one Run',
  { timeout: 4000 },
  async (t) => {
    // Production-shaped path: tryDispatchNext → claim → pause → real createRun +
    // persistRunNow + removeQueueItemInternalNow. Concurrent cancel during the pause
    // must yield 0 or 1 actual Run records — never two.
    setCachedFleetForTests(readyFleetSlot('real-race-slot') as any);
    const _item = addItem(
      {
        flowType: 'fix-bug',
        project: 'farmslot-farm',
        ticketOrPr: 'PROJ-claim-concurrent',
        allowedSlots: ['real-race-slot'],
        workGraphId: 'wg_concurrent',
        workNodeId: 'wn_concurrent',
        autoDispatch: false,
      },
      { kind: 'system' },
    );
    void _item;
    const createdRunIds: string[] = [];
    let releaseGate: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let enteredCreate = false;
    let signalEntered: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });

    initDispatchQueue(
      () => {},
      async (qi, claim) => {
        enteredCreate = true;
        signalEntered();
        // Pause after claim, before durable create — reclaim races here.
        await gate;
        assertQueueClaimHeld(claim, 'pre-durable-createRun');
        const run = createRun({
          flowType: qi.flowType,
          project: qi.project,
          ticketOrPr: qi.ticketOrPr,
          workGraphId: qi.workGraphId,
          workNodeId: qi.workNodeId,
        });
        await persistRunNow(run, 'test-claim-race');
        createdRunIds.push(run.id);
        qi.runId = run.id;
        await removeQueueItemInternalNow(qi.id, 'dispatch-created');
      },
    );

    t.after(async () => {
      releaseGate!();
      await dispatch;
      for (const id of createdRunIds) {
        await cleanupRun(id);
      }
    });

    const dispatch = tryDispatchNext();
    await entered;
    assert.equal(enteredCreate, true, 'create callback must enter (fleet+claim path)');

    // Concurrent reclaim while create is paused after claim.
    const reclaimPromise = cancelGraphQueuedItem({
      workGraphId: 'wg_concurrent',
      workNodeId: 'wn_concurrent',
      reason: 'concurrent-reclaim',
    });
    releaseGate!();
    await Promise.all([dispatch, reclaimPromise]);

    assert.ok(createdRunIds.length <= 1, `expected at most one Run, got ${createdRunIds.length}`);
    // Reclaim during the pre-create gate: claim lost → 0 Runs.
    assert.equal(createdRunIds.length, 0, 'reclaim before durable create yields no Run');
    const liveForNode = getAllRuns().filter(
      (run) =>
        run.workNodeId === 'wn_concurrent' && !['done', 'cancelled', 'failed'].includes(run.status),
    );
    assert.equal(liveForNode.length, 0);

    // Create-wins path: claim, create real Run, then reclaim finds nothing.
    const _item2 = addItem(
      {
        flowType: 'fix-bug',
        project: 'farmslot-farm',
        ticketOrPr: 'PROJ-claim-create-wins',
        allowedSlots: ['real-race-slot'],
        workGraphId: 'wg_create_wins',
        workNodeId: 'wn_create_wins',
        autoDispatch: false,
      },
      { kind: 'system' },
    );
    void _item2;
    const createdWins: string[] = [];
    initDispatchQueue(
      () => {},
      async (qi, claim) => {
        assertQueueClaimHeld(claim, 'pre-durable-createRun');
        const run = createRun({
          flowType: qi.flowType,
          project: qi.project,
          ticketOrPr: qi.ticketOrPr,
          workGraphId: qi.workGraphId,
          workNodeId: qi.workNodeId,
        });
        await persistRunNow(run, 'test-create-wins');
        createdWins.push(run.id);
        qi.runId = run.id;
        await removeQueueItemInternalNow(qi.id, 'dispatch-created');
      },
    );
    t.after(async () => {
      for (const id of createdWins) {
        await cleanupRun(id);
      }
    });
    await tryDispatchNext();
    assert.equal(createdWins.length, 1, 'dispatch creates exactly one Run');
    assert.ok(getRun(createdWins[0]));
    // Reclaim after handoff finds no row.
    const cancelledAfter = await cancelGraphQueuedItem({
      workGraphId: 'wg_create_wins',
      workNodeId: 'wn_create_wins',
      reason: 'after-create',
    });
    assert.equal(cancelledAfter, false);
    assert.equal(createdWins.length, 1, 'still exactly one Run after late reclaim');
  },
);

test('assertQueueClaimHeld rejects after claim revoke/remove on the primitives', async () => {
  // Primitive-level guard: claim + remove + assert. Production tryDispatchNext
  // re-validation is covered by
  // `concurrent reclaim and dispatch against one row creates exactly one Run`.
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-revalidate',
      allowedSlots: ['revalidate-slot'],
      workGraphId: 'wg_revalidate',
      workNodeId: 'wn_revalidate',
    },
    { kind: 'system' },
  );
  let createdRuns = 0;
  initDispatchQueue(
    () => {},
    async (_item, claim) => {
      assertQueueClaimHeld(claim, 'test-create');
      createdRuns += 1;
    },
  );

  const claim = claimQueueItem(item.id, 'dispatch-holder');
  assert.ok(claim);
  removeQueueItemInternal(item.id, 'reclaim-during-await');
  assert.equal(isQueueClaimHeld(claim), false);
  assert.throws(() => assertQueueClaimHeld(claim, 'after-await'), QueueClaimLostError);
  assert.equal(createdRuns, 0);
  assert.equal(releaseQueueClaim(claim), false);
});

test('assertQueueClaimHeld renews an uncontested claim past wall-clock TTL', () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-renew-ttl',
    },
    { kind: 'system' },
  );
  try {
    const claim = claimQueueItem(item.id, 'holder-renew', { ttlMs: 1 });
    assert.ok(claim);
    // Force past wall-clock expiry without reclaim — ownership still matches.
    const expired = new Date(Date.now() - 1_000).toISOString();
    mutateQueueItemForTests(item.id, (record) => {
      record.claimExpiresAt = expired;
    });
    claim.expiresAt = expired;
    assert.equal(isQueueClaimHeld(claim), false, 'isQueueClaimHeld still honors TTL');
    // assert renews rather than treating pure expiry as takeover.
    assert.doesNotThrow(() => assertQueueClaimHeld(claim, 'pre-create'));
    assert.equal(isQueueClaimHeld(claim), true, 'renew extends TTL');
    const renewed = getQueueSnapshot().find((record) => record.id === item.id);
    assert.ok(Date.parse(renewed!.claimExpiresAt!) > Date.now());
  } finally {
    if (getQueueSnapshot().some((q) => q.id === item.id)) {
      removeQueueItemInternal(item.id, 'test-cleanup');
    }
  }
});

test('reclaimExpiredClaims restores stranded dispatching rows to queued', () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-expired-strand',
    },
    { kind: 'system' },
  );
  const claim = claimQueueItem(item.id, 'holder-expire', { ttlMs: 1 });
  assert.ok(claim);
  assert.equal(getQueueSnapshot().find((record) => record.id === item.id)?.status, 'dispatching');
  // Force past expiry without waiting.
  const n = reclaimExpiredClaims(Date.parse(claim.expiresAt) + 1);
  assert.ok(n >= 1);
  assert.equal(getQueueSnapshot().find((record) => record.id === item.id)?.status, 'queued');
  assert.equal(isQueueClaimHeld(claim), false);
  // Fresh claim is possible again.
  const again = claimQueueItem(item.id, 'holder-retry');
  assert.ok(again);
  removeQueueItemInternal(item.id, 'test-cleanup');
});

test('assertQueueClaimHeld stops create after mid-callback revoke', async () => {
  // Does not rely on fleet/slot selection: claim first, then drive the
  // production createAndStartRun-shaped callback with a pause before the
  // durable-create guard (mirrors runCreate's beforeCreate hook).
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-claim-mid-callback',
      workGraphId: 'wg_mid',
      workNodeId: 'wn_mid',
    },
    { kind: 'system' },
  );
  let createdRuns = 0;
  let enteredCallback = false;
  let releaseGate: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const claim = claimQueueItem(item.id, 'mid-holder');
  assert.ok(claim);

  // Simulate createAndStartRun body: await work, then beforeCreate guard.
  const createPath = (async () => {
    enteredCallback = true;
    await gate;
    assertQueueClaimHeld(claim, 'pre-durable-createRun');
    createdRuns += 1;
  })();

  assert.equal(enteredCallback, true);
  await cancelGraphQueuedItem({
    workGraphId: 'wg_mid',
    workNodeId: 'wn_mid',
    reason: 'mid-callback-reclaim',
  });
  releaseGate!();
  await assert.rejects(() => createPath, QueueClaimLostError);
  assert.equal(createdRuns, 0);
});

test('loadQueue drops dispatching rows stamped with a terminal Run', async () => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-stamp-terminal-reconcile',
  });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  const item = addItem(
    {
      autoDispatch: false,
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-stamp-terminal-reconcile',
    },
    { kind: 'system' },
  );
  const claim = claimQueueItem(item.id, 'holder-terminal');
  assert.ok(claim);
  stampQueueItemRunId(item.id, run.id);
  await persistQueueNow();

  // Simulate restart: clear in-memory queue and reload from disk.
  // loadQueue reads the same isolated test queue file.
  await loadQueue();
  assert.ok(
    !getQueueSnapshot().some((q) => q.id === item.id),
    'terminal stamped handoff must not requeue',
  );
  await cleanupRun(run.id);
});

test('reclaimExpiredClaims drops stamped rows whose Run still exists', async () => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-stamp-expire-drop',
  });
  const item = addItem(
    {
      autoDispatch: false,
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-stamp-expire-drop',
    },
    { kind: 'system' },
  );
  const claim = claimQueueItem(item.id, 'holder-stamp-expire', { ttlMs: 1 });
  assert.ok(claim);
  await stampQueueItemRunIdNow(item.id, run.id);
  const n = reclaimExpiredClaims(Date.parse(claim.expiresAt) + 1);
  assert.ok(n >= 1);
  assert.ok(
    !getQueueSnapshot().some((q) => q.id === item.id),
    'stamped expired claim must drop, not requeue',
  );
  await cleanupRun(run.id);
});

test('loadQueue drops higher-attempt launch row when a live run owns the candidate', async () => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-attempt-mismatch',
    workGraphId: 'wg_attempt_mismatch',
    workNodeId: 'wn_attempt_mismatch',
    launchPlanId: 'plan_attempt',
    launchCandidateId: 'cand_attempt',
    launchAttempt: 1,
  });
  const item = addItem(
    {
      autoDispatch: false,
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-attempt-mismatch',
      workGraphId: 'wg_attempt_mismatch',
      workNodeId: 'wn_attempt_mismatch',
      launchPlanId: 'plan_attempt',
      launchCandidateId: 'cand_attempt',
      launchAttempt: 2,
    },
    { kind: 'system' },
  );
  assert.equal(item.status, 'queued');
  await persistQueueNow();
  await loadQueue();
  assert.ok(
    !getQueueSnapshot().some((q) => q.id === item.id),
    'live attempt-1 owner must drop attempt-2 requeue row after crash between revive and drop',
  );
  await cleanupRun(run.id);
});

test('loadQueue keeps legacy undefined-attempt launch row against live attempt-bearing run', async () => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-legacy-attempt',
    workGraphId: 'wg_legacy_attempt',
    workNodeId: 'wn_legacy_attempt',
    launchPlanId: 'plan_legacy',
    launchCandidateId: 'cand_legacy',
    launchAttempt: 1,
  });
  const item = addItem(
    {
      autoDispatch: false,
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-legacy-attempt',
      workGraphId: 'wg_legacy_attempt',
      workNodeId: 'wn_legacy_attempt',
      launchPlanId: 'plan_legacy',
      launchCandidateId: 'cand_legacy',
    },
    { kind: 'system' },
  );
  // Simulate legacy disk row without launchAttempt.
  mutateQueueItemForTests(item.id, (record) => {
    delete record.launchAttempt;
    record.status = 'dispatching';
  });
  await persistQueueNow();
  await loadQueue();
  const reloaded = getQueueSnapshot().find((q) => q.id === item.id);
  assert.ok(reloaded, 'undefined !== 1 must re-queue (restart attempt matrix)');
  assert.equal(reloaded.status, 'queued');
  // A retry timer from an earlier test would otherwise dispatch this row into a later test.
  removeQueueItemInternal(item.id, 'test-cleanup');
  await cleanupRun(run.id);
});

test('loadQueue drops queued rows whose handoff is already owned by a live Run', async () => {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-queued-live-owner',
    workGraphId: 'wg_queued_live',
    workNodeId: 'wn_queued_live',
  });
  const item = addItem(
    {
      autoDispatch: false,
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-queued-live-owner',
      workGraphId: 'wg_queued_live',
      workNodeId: 'wn_queued_live',
    },
    { kind: 'system' },
  );
  assert.equal(item.status, 'queued');
  await persistQueueNow();
  await loadQueue();
  assert.ok(
    !getQueueSnapshot().some((q) => q.id === item.id),
    'queued row with live owner must not survive restart',
  );
  await cleanupRun(run.id);
});

test('cancelGraphQueuedItem leaves stamped live handoffs alone', async () => {
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-cancel-stamped-live',
      workGraphId: 'wg_cancel_stamp',
      workNodeId: 'wn_cancel_stamp',
    },
    { kind: 'system' },
  );
  const claim = claimQueueItem(item.id, 'holder-stamp');
  assert.ok(claim);
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-cancel-stamped-live',
    workGraphId: 'wg_cancel_stamp',
    workNodeId: 'wn_cancel_stamp',
  });
  stampQueueItemRunId(item.id, run.id);
  const cancelled = await cancelGraphQueuedItem({
    workGraphId: 'wg_cancel_stamp',
    workNodeId: 'wn_cancel_stamp',
    reason: 'should-skip-stamped-live',
  });
  assert.equal(cancelled, false);
  assert.ok(
    getQueueSnapshot().some((q) => q.id === item.id),
    'stamped live row remains',
  );
  await removeQueueItemInternalNow(item.id, 'test-cleanup');
  await cleanupRun(run.id);
});

test('partial create after durable stamp drops the row instead of requeueing', async (t) => {
  setCachedFleetForTests(readyFleetSlot('partial-slot') as any);
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-partial-create-drop',
      allowedSlots: ['partial-slot'],
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  let partialRunId: string | undefined;
  initDispatchQueue(
    () => {},
    async (queued, claim) => {
      assertQueueClaimHeld(claim, 'partial-create');
      const run = createRun({
        flowType: 'fix-bug',
        project: 'farmslot-farm',
        ticketOrPr: 'PROJ-partial-create-drop',
      });
      partialRunId = run.id;
      await stampQueueItemRunIdNow(queued.id, run.id);
      await persistRunNow(run, 'test-durable-before-fail');
      throw new Error('simulated post-stamp failure');
    },
  );
  t.after(async () => {
    if (partialRunId && getRun(partialRunId)) await cleanupRun(partialRunId);
  });
  await tryDispatchNext();
  assert.ok(partialRunId, 'callback must create a Run before failing');
  assert.ok(getRun(partialRunId));
  assert.ok(
    !getQueueSnapshot().some((q) => q.id === item.id),
    'durable partial create must drop the queue row, not requeue',
  );
});

test('memory-only create failure requeues and purges the orphan Run', async (t) => {
  setCachedFleetForTests(readyFleetSlot('memory-only-slot') as any);
  const item = addItem(
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-memory-only-create',
      allowedSlots: ['memory-only-slot'],
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  let orphanId: string | undefined;
  initDispatchQueue(
    () => {},
    async (queued, claim) => {
      assertQueueClaimHeld(claim, 'memory-only-create');
      // Defer disk write so the catch path sees a memory-only orphan.
      const run = createRun(
        {
          flowType: 'fix-bug',
          project: 'farmslot-farm',
          ticketOrPr: 'PROJ-memory-only-create',
        },
        { deferBackgroundPersist: true },
      );
      orphanId = run.id;
      await stampQueueItemRunIdNow(queued.id, run.id);
      throw new Error('simulated persist failure before run file');
    },
  );
  t.after(async () => {
    if (orphanId && getRun(orphanId)) await cleanupRun(orphanId);
  });
  await tryDispatchNext();
  assert.ok(orphanId);
  assert.equal(getRun(orphanId), undefined, 'memory-only orphan must be purged');
  const requeued = getQueueSnapshot().find((q) => q.id === item.id);
  assert.ok(requeued, 'row must be requeued for retry');
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.runId, undefined);
});

test('an upgraded queue row does not turn a failed scheduler placement into a pin', async () => {
  const first = readyFleetSlot('upgrade-a');
  const next = readyFleetSlot('upgrade-b');
  setCachedFleetForTests({
    ...next,
    slots: [{ ...first.slots[0], agent: 'working' }, ...next.slots],
  });
  const legacy: QueueItem = {
    id: 'legacy-failed-placement',
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'PROJ-383-upgrade',
    slotId: 'upgrade-a',
    priority: 1,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  await writeFile(
    isolatedTestPath('farmslot-test-dispatch-queue', '.json'),
    JSON.stringify([{ ...legacy, originator: { kind: 'system' } }]),
  );
  await loadQueue();
  const attempts: Array<{ slotId?: string; requestedSlotId?: string | null }> = [];
  initDispatchQueue(
    () => {},
    async (queued, _claim, callerRequest) => {
      assert.ok(callerRequest);
      const run = buildRunRecord(
        { ...callerRequest, slotId: queued.slotId },
        { dispatchRequest: callerRequest },
      );
      attempts.push({ slotId: queued.slotId, requestedSlotId: run.requestedSlotId });
    },
  );
  await tryDispatchNext();
  assert.deepEqual(attempts, [{ slotId: 'upgrade-b', requestedSlotId: null }]);
});

for (const previousSlot of ['free', 'busy'] as const) {
  test(`automatic queue placement stays unpinned after a failed create and persisted retry with the previous slot ${previousSlot}`, async () => {
    const firstFleet = readyFleetSlot('retry-a');
    setCachedFleetForTests({ ...firstFleet, slots: [...firstFleet.slots] });
    const item = addItem(
      {
        flowType: 'dev',
        project: 'farmslot-farm',
        ticketOrPr: 'PROJ-383-queue-retry',
        autoDispatch: false,
      },
      { kind: 'system' },
    );
    const attempts: Array<{
      slotId: string | undefined;
      requestedSlotId: string | null | undefined;
    }> = [];
    initDispatchQueue(
      () => {},
      async (queued, claim, callerRequest) => {
        assertQueueClaimHeld(claim, 'queue-retry');
        assert.ok(callerRequest);
        const run = buildRunRecord(
          { ...callerRequest, slotId: queued.slotId },
          { dispatchRequest: callerRequest },
        );
        attempts.push({ slotId: queued.slotId, requestedSlotId: run.requestedSlotId });
        if (attempts.length === 1) throw new Error('simulated pre-create failure');
      },
    );
    await tryDispatchNext();
    await persistQueueNow();
    await loadQueue();
    const nextFleet = readyFleetSlot('retry-b');
    setCachedFleetForTests({
      ...nextFleet,
      slots: [
        { ...firstFleet.slots[0], agent: previousSlot === 'busy' ? 'working' : 'idle' },
        ...nextFleet.slots,
      ],
    });
    await tryDispatchNext();
    assert.deepEqual(attempts, [
      { slotId: 'retry-a', requestedSlotId: null },
      { slotId: previousSlot === 'busy' ? 'retry-b' : 'retry-a', requestedSlotId: null },
    ]);
    assert.equal(
      getQueueSnapshot().some((queued) => queued.id === item.id),
      false,
    );
  });
}

test('PR queue prepares cold allowed slots while respecting busy slots and model constraints', async () => {
  setQueueDispatchPressureCaptureForTests(admitAllPressure);
  const slots: SlotStatus[] = [
    { ...readyFleetSlot('allowed-a').slots[0], agent: 'working' },
    {
      ...readyFleetSlot('allowed-b').slots[0],
      dispatchable: false,
      warm: false,
      health: { ssh: 'LOCAL', device: 'ios:OFF', devserver: 'OFF', cdp: 'OFF', fixtures: '0/2' },
    },
    readyFleetSlot('unlisted').slots[0],
  ];
  const item: QueueItem = {
    id: 'pr-selection',
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'owner/repo#42',
    priority: 10,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  const first = {
    slotId: 'allowed-a',
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'high',
    mode: 'cold' as const,
  };
  const second = {
    slotId: 'allowed-b',
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'medium',
    mode: 'cold' as const,
  };
  assert.equal(await selectPRQueueExecution(slots, item, [first], false), null);
  assert.equal(await selectPRQueueExecution(slots, item, [first, second], false), 'allowed-b');
  assert.equal(item.effort, 'medium');
  assert.deepEqual(item.allowedSlots, ['allowed-b']);
});

/** A project with `slot_selection.physical_devices: on-request`, a phone and a simulator. */
async function onRequestPRFixture(t: TestContext, label: string) {
  setQueueDispatchPressureCaptureForTests(admitAllPressure);
  const project = `physical-devices-${process.pid}-${label}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  await mkdir(projectDir, { recursive: true });
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({ name: project, slot_selection: { physical_devices: 'on-request' } }),
  );
  const sim: SlotStatus = { ...readyFleetSlot('sim').slots[0], project };
  const phone: SlotStatus = {
    ...readyFleetSlot('macpro-mm-pixel6').slots[0],
    project,
    platform: 'android',
    health: { ssh: 'LOCAL', device: 'emu:OK', devserver: 'OK', cdp: '-', fixtures: '-' },
    resources: { 'android-device': { adb_serial: '29071JEGR20638' } },
  };
  const item: QueueItem = {
    id: `pr-${label}`,
    flowType: 'review-pr',
    project,
    ticketOrPr: 'owner/repo#44',
    priority: 10,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  // The preferred model runs only on the phone; the fallback runs on the simulator.
  const choice = (slotId: string, effort: string) =>
    ({ slotId, runner: 'codex', model: 'gpt-6-astra', effort, mode: 'cold' }) as const;
  const choices = [choice(phone.slot, 'high'), choice(sim.slot, 'medium')];
  return { sim, phone, item, choices, busySim: { ...sim, agent: 'working' as const } };
}

test('PR queue tries the next execution group when on-request refuses a phone-only group', async (t) => {
  const { sim, phone, item, choices, busySim } = await onRequestPRFixture(t, 'groups');
  const declared = isPinnedPRExecution(choices);
  assert.equal(declared, false);
  assert.equal(
    await selectPRQueueExecution([phone, sim], { ...item }, choices, declared),
    sim.slot,
  );
  // Narrowing to the [phone] group is not an operator pin.
  await assert.rejects(
    selectPRQueueExecution([phone, busySim], { ...item }, choices, declared),
    /macpro-mm-pixel6: Physical device slot is reserved for runs that request a device/,
  );
  // A policy declaring only the phone is an operator pin.
  const exact = [choices[0]];
  assert.equal(
    await selectPRQueueExecution([phone, sim], item, exact, isPinnedPRExecution(exact)),
    phone.slot,
  );
});

test('a PR retry pins neither from written-back fields nor from filtered choices', async (t) => {
  const { sim, phone, item, choices, busySim } = await onRequestPRFixture(t, 'retry');
  const declared = isPinnedPRExecution(choices);
  const selected = await selectPRQueueExecution([phone, sim], item, choices, declared);
  assert.equal(selected, sim.slot);
  // tryDispatchNext records the pick; a failed create requeues the item with both fields set.
  item.slotId = selected!;
  assert.deepEqual(item.allowedSlots, [sim.slot]);
  await assert.rejects(
    selectPRQueueExecution([phone, busySim], item, choices, declared),
    /macpro-mm-pixel6: Physical device slot is reserved/,
  );
  // Admission later drops the removed sim, leaving the phone as the only admitted choice.
  await assert.rejects(
    selectPRQueueExecution([phone], item, [choices[0]], declared),
    /macpro-mm-pixel6: Physical device slot is reserved/,
  );
});

test('PR queue filters every disabled member of a mixed model group before scoring', async () => {
  setQueueDispatchPressureCaptureForTests(admitAllPressure);
  const cold = {
    ...readyFleetSlot('allowed-cold').slots[0],
    dispatchable: false,
    warm: false,
    health: { ssh: 'LOCAL', device: 'ios:OFF', devserver: 'OFF', cdp: 'OFF', fixtures: '0/2' },
  };
  const disabled = { ...readyFleetSlot('disabled-warm').slots[0], enabled: false };
  const item: QueueItem = {
    id: 'pr-disabled-mixed',
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'owner/repo#43',
    priority: 10,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  const models = [cold, disabled].map((slot) => ({
    slotId: slot.slot,
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'high',
    mode: 'cold' as const,
  }));
  assert.equal(await selectPRQueueExecution([cold, disabled], item, models, false), 'allowed-cold');
  assert.deepEqual(item.allowedSlots, ['allowed-cold']);
});

test('dispatch.queue.add rejects removed review choices before project lookup', async () => {
  await assert.rejects(
    dispatchQueueAdd({
      flowType: 'dev',
      project: 'no-such-project-needed',
      ticketOrPr: 'PROJ-invalid-review',
      reviewSequence: [
        {
          runner: 'codex',
          model: null,
          effort: null,
          mode: 'cold',
          scope: 'full',
        } as unknown as ReviewSelection,
      ],
    }),
    /unsupported property.*scope/,
  );
  assert(!getQueueSnapshot().some((item) => item.ticketOrPr === 'PROJ-invalid-review'));
});

test('dispatch.queue.add refuses pipelineReview none without artifact-only before project lookup', async () => {
  await assert.rejects(
    dispatchQueueAdd({
      flowType: 'dev',
      project: 'no-such-project-needed',
      ticketOrPr: 'PROJ-pipeline-review-off',
      pipelineReview: 'none',
    }),
    /pipelineReview none is only for artifact-only runs/,
  );
  assert(!getQueueSnapshot().some((item) => item.ticketOrPr === 'PROJ-pipeline-review-off'));
});

test('dispatch.queue.update preserves ordered WARM/COLD selections and effort', async (t) => {
  const initial: ReviewSelection = {
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'high',
    mode: 'cold',
  };
  const item = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-review-sequence',
      reviewSequence: [initial],
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  t.after(() => removeItem(item.id));
  const second: ReviewSelection = { ...initial, mode: 'warm', effort: 'low' };
  const updated = updateItem(
    {
      itemId: item.id,
      reviewSequence: [initial, second],
      reviewSequenceContext: {
        reviewLineages: [null, { repository: 'owner/repo', prNumber: 42, reviewId: 'lineage' }],
      },
    },
    { kind: 'system' },
  );
  assert.deepEqual(updated.reviewSequence, [initial, second]);
  assert.equal(updated.id, item.id);
});

test('queue source selections survive snapshots and preview and reject unsupported local inputs', async (t) => {
  const selections = [{ sourceId: 'pack', selection: 'branch' as const, ref: 'experiment' }];
  const item = addItem(
    {
      project: 'farmslot-farm',
      flowType: 'dev',
      ticketOrPr: 'QUEUE-SOURCE-1',
      sourceSelections: selections,
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  t.after(() => removeItem(item.id));
  selections[0].ref = 'edited-after-request';
  assert.equal(
    listItems().find((row) => row.id === item.id)?.sourceSelections?.[0].ref,
    'experiment',
  );
  assert.equal(buildQueuePreviewParams(item).sourceSelections?.[0].ref, 'experiment');
  const changed = updateItem(
    { itemId: item.id, sourceSelections: [{ sourceId: 'pack', selection: 'main' }] },
    { kind: 'system' },
  );
  assert.deepEqual(changed.sourceSelections, [{ sourceId: 'pack', selection: 'main' }]);
  assert.throws(
    () =>
      updateItem(
        {
          itemId: item.id,
          sourceSelections: [{ sourceId: 'pack', selection: 'branch', ref: '/tmp/local' }],
        },
        { kind: 'system' },
      ),
    /pushed branch/,
  );
  assert.deepEqual(listItems().find((row) => row.id === item.id)?.sourceSelections, [
    { sourceId: 'pack', selection: 'main' },
  ]);
});

test('a stored row with an invalid originator or delegation refuses only itself', async () => {
  assert.throws(
    () =>
      addItem(
        { flowType: 'fix-bug', project: 'farmslot-farm', ticketOrPr: 'PROJ-delegate-refused' },
        { kind: 'system' },
        { delegatedOwnerPrincipalId: 'farm-automation' },
      ),
    /Only a direct static review can be delegated/,
  );
  const invalid = addItem(
    { flowType: 'fix-bug', project: 'farmslot-farm', ticketOrPr: 'PROJ-invalid-originator' },
    { kind: 'principal', principalId: 'person' },
  );
  const delegated = addItem(
    { flowType: 'fix-bug', project: 'farmslot-farm', ticketOrPr: 'PROJ-invalid-delegation' },
    { kind: 'principal', principalId: 'person' },
  );
  const valid = addItem(
    { flowType: 'fix-bug', project: 'farmslot-farm', ticketOrPr: 'PROJ-valid-originator' },
    { kind: 'principal', principalId: 'person', principalGeneration: 1 },
  );
  // Generation zero is never stored explicitly, so this record is invalid.
  mutateQueueItemForTests(invalid.id, (record) => {
    record.originator = { kind: 'principal', principalId: 'person', principalGeneration: 0 };
  });
  mutateQueueItemForTests(delegated.id, (record) => {
    record.delegatedOwnerPrincipalId = 'farm-automation';
  });
  await persistQueueNow();
  try {
    await loadQueue();
    const rows = new Map(getQueueSnapshot().map((row) => [row.id, row]));
    assert.equal(rows.get(invalid.id)?.status, 'queued');
    assert.match(rows.get(invalid.id)?.waitingReason ?? '', /originator is invalid/);
    assert.equal(queueRecordOriginator(invalid.id), undefined);
    assert.equal(rows.get(delegated.id)?.delegatedOwnerPrincipalId, undefined);
    assert.match(rows.get(delegated.id)?.waitingReason ?? '', /Only a direct static review/);
    assert.equal(queueRecordOriginator(delegated.id), undefined);
    assert.deepEqual(queueRecordOriginator(valid.id), {
      kind: 'principal',
      principalId: 'person',
      principalGeneration: 1,
    });
  } finally {
    for (const row of [invalid, delegated, valid]) removeItem(row.id);
  }
});

test(
  'fixture reset waits for dispatch and cancels the retry its callback schedules',
  { timeout: 4000 },
  async (t) => {
    const fleet = readyFleetSlot('isolation-slot');
    setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });
    addItem(
      {
        flowType: 'dev',
        project: 'farmslot-farm',
        ticketOrPr: 'Dispatch queue isolation',
        allowedSlots: ['isolation-slot'],
        autoDispatch: false,
      },
      { kind: 'system' },
    );
    let enter: () => void;
    let release: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.after(() => release!());
    const cancelImmediate = t.mock.method(globalThis, 'clearImmediate');
    initDispatchQueue(
      () => {},
      async (_item, claim) => {
        enter();
        await gate;
        assertQueueClaimHeld(claim, 'fixture-finishing');
      },
    );
    const dispatch = tryDispatchNext();
    await entered;
    await persistQueueNow();
    let drained = false;
    const reset = resetDispatchQueueForTests().then(() => {
      drained = true;
    });
    await Promise.resolve();
    await persistQueueNow();
    assert.equal(drained, false, 'reset must not return while the callback is running');
    release!();
    await Promise.all([dispatch, reset]);
    assert.equal(cancelImmediate.mock.calls.length, 1, 'the finishing callback scheduled a retry');
    assert.deepEqual(getQueueSnapshot(), []);
    await loadQueue();
    assert.deepEqual(getQueueSnapshot(), [], 'all older persistence writes finished before reset');
  },
);

test(
  'fixture reset cancels backed-off retries and retires its dispatch callback',
  { timeout: 4000 },
  async (t) => {
    const fleet = readyFleetSlot('retry-isolation-slot');
    setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });
    const scheduled = t.mock.method(globalThis, 'setTimeout');
    const cancelled = t.mock.method(globalThis, 'clearTimeout');
    let calls = 0;
    initDispatchQueue(
      () => {},
      async (item, claim) => {
        calls++;
        removeQueueItemInternal(item.id, 'fixture-revoke');
        throw new QueueClaimLostError(claim, 'fixture-revoke');
      },
    );
    for (let index = 0; index < 2; index++) {
      addItem(
        {
          flowType: 'dev',
          project: 'farmslot-farm',
          ticketOrPr: 'Dispatch queue retry isolation',
          allowedSlots: ['retry-isolation-slot'],
          autoDispatch: false,
        },
        { kind: 'system' },
      );
      await tryDispatchNext();
    }
    assert.equal(calls, 2);
    const retry = scheduled.mock.calls.find((call) => call.arguments[1] === 250);
    assert.ok(retry, 'the second lost claim schedules a backed-off retry');
    await resetDispatchQueueForTests();
    assert.ok(cancelled.mock.calls.some((call) => call.arguments[0] === retry.result));
    const next = addItem(
      { flowType: 'dev', project: 'farmslot-farm', ticketOrPr: 'Next isolated queue fixture' },
      { kind: 'system' },
    );
    await tryDispatchNext();
    assert.equal(calls, 2, 'the old callback cannot run in the next fixture');
    await persistQueueNow();
    await loadQueue();
    assert.deepEqual(
      getQueueSnapshot().map((row) => row.id),
      [next.id],
    );
  },
);

test('AUTH_FORBIDDEN during auto-dispatch cancels the doomed row, stops retries, and marks linked backlog needs-attention', async (t) => {
  const backlog = await import('./store.js');
  const prevOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const prevPosture = process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'farm-automation';
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  t.after(() => {
    if (prevOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwner;
    if (prevPosture === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
    else process.env.FARMSLOT_NATIVE_OWNER_POSTURE = prevPosture;
  });

  backlog.initBacklogStore(() => {});
  const created = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Auth forbidden propagation fixture',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    { kind: 'principal', principalId: 'arthur' },
  );
  t.after(async () => {
    try {
      await backlog.deleteBacklogItem(created.item.id);
    } catch {
      // Already deleted by the test assertion below.
    }
  });

  const enqueued = await backlog.enqueueBacklogItem(
    { itemId: created.item.id },
    {},
    { kind: 'principal', principalId: 'arthur' },
  );
  const later = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'AUTH-FORBIDDEN-FOLLOWUP',
      allowedSlots: ['auth-forbidden-slot'],
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );

  const attempted: string[] = [];
  initDispatchQueue(
    () => {},
    async (item, claim) => {
      assertQueueClaimHeld(claim, 'test-auth-forbidden');
      attempted.push(item.id);
      if (item.id === enqueued.queueItem.id) {
        requireNativeProfileOwner('arthur');
      }
    },
  );
  const fleet = readyFleetSlot('auth-forbidden-slot');
  setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });

  // Single tryDispatchNext() cancels doomed AUTH_FORBIDDEN row AND advances immediately to dispatch `later`.
  await tryDispatchNext();
  assert.deepEqual(attempted, [enqueued.queueItem.id, later.id]);
  // Subsequent ticks must not retry the cancelled row.
  await tryDispatchNext();
  assert.deepEqual(attempted, [enqueued.queueItem.id, later.id]);

  await flushPendingBacklogRefusals();
  assert.deepEqual(getPendingBacklogRefusals(), []);

  const cancelledRow = getQueueSnapshot().find((row) => row.id === enqueued.queueItem.id);
  assert.equal(cancelledRow?.status, 'cancelled');
  assert.match(
    cancelledRow?.waitingReason ?? '',
    /current principal 'arthur' does not match configured native runner owner 'farm-automation'/,
  );
  assert.equal(
    listItems().some((row) => row.id === enqueued.queueItem.id),
    false,
    'doomed row must leave the active waiting list',
  );

  const updatedBacklog = backlog.getBacklogItemSnapshot(created.item.id);
  assert.equal(updatedBacklog?.status, 'needs-attention');
  assert.equal(updatedBacklog?.queuedQueueItemId, undefined);
  assert.match(
    updatedBacklog?.lastDispatchError ?? '',
    /current principal 'arthur' does not match configured native runner owner 'farm-automation'/,
  );

  // Reload reconciliation must not flip the needs-attention item back to queued because of the cancelled row.
  await backlog.loadBacklog();
  assert.equal(backlog.getBacklogItemSnapshot(created.item.id)?.status, 'needs-attention');
  // Deleting the needs-attention backlog item purges its cancelled queue row without creating an orphan.
  await backlog.deleteBacklogItem(created.item.id);
  assert.equal(
    getQueueSnapshot().some((row) => row.id === enqueued.queueItem.id),
    false,
    'deleteBacklogItem must purge cancelled linked queue rows',
  );
  assert.deepEqual(backlog.listOrphanedBacklogQueueItems(), []);
});

test('manual recovery clears lastDispatchError, cancelled prWork/launchCandidateId allow retry, and transient errors still requeue', async (t) => {
  const backlog = await import('./store.js');
  const prevOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const prevPosture = process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'farm-automation';
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  t.after(() => {
    if (prevOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwner;
    if (prevPosture === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
    else process.env.FARMSLOT_NATIVE_OWNER_POSTURE = prevPosture;
  });

  backlog.initBacklogStore(() => {});
  const created = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Manual recovery and transient retry fixture',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    { kind: 'principal', principalId: 'arthur' },
  );
  t.after(async () => {
    try {
      await backlog.deleteBacklogItem(created.item.id);
    } catch {
      // Already cleaned up.
    }
  });

  const firstEnq = await backlog.enqueueBacklogItem(
    { itemId: created.item.id },
    {},
    { kind: 'principal', principalId: 'arthur' },
  );
  const transientRow = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'TRANSIENT-RETRY-1',
      allowedSlots: ['recovery-slot'],
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  let transientAttempts = 0;
  initDispatchQueue(
    () => {},
    async (item, claim) => {
      assertQueueClaimHeld(claim, 'test-recovery-and-transient');
      if (item.id === firstEnq.queueItem.id) {
        requireNativeProfileOwner('arthur');
      }
      if (item.id === transientRow.id) {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          throw new Error('transient slot lock contention');
        }
      }
    },
  );
  const fleet = readyFleetSlot('recovery-slot');
  setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });

  // Pass 1: AUTH_FORBIDDEN cancels firstEnq and advances immediately to transientRow, which fails transiently and re-queues.
  await tryDispatchNext();
  await flushPendingBacklogRefusals();
  assert.equal(transientAttempts, 1);
  assert.equal(
    listItems().some((row) => row.id === transientRow.id),
    true,
    'transient dispatch failure must remain queued for retry',
  );
  assert.equal(backlog.getBacklogItemSnapshot(created.item.id)?.status, 'needs-attention');

  // Pass 2: transientRow retries and succeeds while cancelled firstEnq is never retried.
  await tryDispatchNext();
  assert.equal(transientAttempts, 2);
  assert.equal(
    listItems().some((row) => row.id === transientRow.id),
    false,
  );

  // Manual recovery: markBacklogItemReady -> enqueueBacklogItem as valid owner clears lastDispatchError.
  await backlog.markBacklogItemReady({ itemId: created.item.id });
  const recovered = await backlog.enqueueBacklogItem(
    { itemId: created.item.id },
    {},
    { kind: 'principal', principalId: 'farm-automation' },
  );
  assert.equal(recovered.item.status, 'queued');
  assert.equal(recovered.item.lastDispatchError, undefined);
  await backlog.dequeueBacklogItem({ itemId: created.item.id });
  await backlog.deleteBacklogItem(created.item.id);

  // Cancelled prWork and launchCandidateId rows must not block addItem() retry.
  const prWork: NonNullable<QueueItem['prWork']> = {
    id: 'pr-work-retry-1',
    kind: 'review',
    sourceId: 'rule-1',
    pr: { host: 'github.com', repo: 'owner/repo', number: 99 },
    headSha: 'abc1234',
  };
  const firstPr = addItem(
    {
      flowType: 'review-pr',
      project: 'farmslot-farm',
      ticketOrPr: 'owner/repo#99',
      prWork,
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  mutateQueueItemForTests(firstPr.id, (record) => {
    record.status = 'cancelled';
  });
  const retriedPr = addItem(
    {
      flowType: 'review-pr',
      project: 'farmslot-farm',
      ticketOrPr: 'owner/repo#99',
      prWork,
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  assert.notEqual(retriedPr.id, firstPr.id);
  assert.equal(retriedPr.status, 'queued');
  removeItem(retriedPr.id);

  const firstCandidate = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'MANUAL-000999',
      backlogItemId: 'backlog-retry-1',
      launchPlanId: 'plan-retry-1',
      launchCandidateId: 'cand-retry-1',
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  mutateQueueItemForTests(firstCandidate.id, (record) => {
    record.status = 'cancelled';
  });
  const retriedCandidate = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'MANUAL-000999',
      backlogItemId: 'backlog-retry-1',
      launchPlanId: 'plan-retry-1',
      launchCandidateId: 'cand-retry-1',
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  assert.notEqual(retriedCandidate.id, firstCandidate.id);
  assert.equal(retriedCandidate.status, 'queued');
  removeQueueItemInternal(retriedCandidate.id, 'test-cleanup');
  removeQueueItemInternal(firstCandidate.id, 'test-cleanup');
  removeQueueItemInternal(firstPr.id, 'test-cleanup');
});

test('pending AUTH_FORBIDDEN backlog refusal survives restart crash between queue persist and backlog write', async (t) => {
  const backlog = await import('./store.js');
  backlog.initBacklogStore(() => {});
  const created = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Crash recovery backlog refusal fixture',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    { kind: 'principal', principalId: 'arthur' },
  );
  t.after(async () => {
    try {
      await backlog.deleteBacklogItem(created.item.id);
    } catch {
      // Already cleaned up.
    }
  });

  const enqueued = await backlog.enqueueBacklogItem(
    { itemId: created.item.id },
    {},
    { kind: 'principal', principalId: 'arthur' },
  );
  const exactReason =
    "Native execution requires this principal to own the configured native runner profile: current principal 'arthur' does not match configured native runner owner 'farm-automation'";

  // Simulate crash right after queue persisted cancelled + pendingBacklogRefusal, before backlog.json updated.
  mutateQueueItemForTests(enqueued.queueItem.id, (record) => {
    record.status = 'cancelled';
    record.waitingReason = exactReason;
    record.pendingBacklogRefusal = {
      backlogItemId: created.item.id,
      queueItemId: enqueued.queueItem.id,
      reason: exactReason,
    };
  });
  await persistQueueNow();

  // Startup sequence: loadQueue() then loadBacklog().
  await loadQueue();
  assert.equal(
    listItems().some((row) => row.id === enqueued.queueItem.id),
    false,
  );
  assert.deepEqual(getPendingBacklogRefusals(), [
    {
      backlogItemId: created.item.id,
      queueItemId: enqueued.queueItem.id,
      reason: exactReason,
    },
  ]);

  await backlog.loadBacklog();
  const recovered = backlog.getBacklogItemSnapshot(created.item.id);
  assert.equal(recovered?.status, 'needs-attention');
  assert.equal(recovered?.queuedQueueItemId, undefined);
  assert.equal(recovered?.lastDispatchError, exactReason);
  assert.deepEqual(getPendingBacklogRefusals(), []);

  // Subsequent restart drops the now-settled cancelled row cleanly.
  await loadQueue();
  assert.equal(
    getQueueSnapshot().some((row) => row.id === enqueued.queueItem.id),
    false,
  );
  await backlog.deleteBacklogItem(created.item.id);
});

test('refused comparison candidate does not auto-rematerialize on restart while baseline run exists', async (t) => {
  const backlog = await import('./store.js');
  backlog.initBacklogStore(() => {});
  const planId = 'plan-comparison-refusal';
  const created = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Launch plan comparison refusal fixture',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
      launchPlan: {
        version: 1,
        id: planId,
        candidates: [
          {
            id: 'baseline',
            label: 'Baseline',
            role: 'baseline',
            runner: 'claude',
            slotPolicy: { kind: 'spread' },
          },
          {
            id: 'cmp-1',
            label: 'Comparison',
            role: 'comparison',
            variant: 'cmp-codex',
            runner: 'codex',
            slotPolicy: { kind: 'spread' },
          },
        ],
      },
    },
    { kind: 'principal', principalId: 'arthur' },
  );
  let baselineRunId: string | undefined;
  t.after(async () => {
    if (baselineRunId) {
      updateRun(baselineRunId, { status: 'cancelled', completedAt: new Date().toISOString() });
      await deleteRun(baselineRunId);
    }
    try {
      await backlog.deleteBacklogItem(created.item.id);
    } catch {
      // Already cleaned up or linked.
    }
  });

  const enqueued = await backlog.enqueueBacklogItem(
    { itemId: created.item.id },
    {},
    { kind: 'principal', principalId: 'arthur' },
  );
  const baselineRun = createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    launchPlanId: planId,
    launchCandidateId: 'baseline',
    launchAttempt: 1,
  });
  baselineRunId = baselineRun.id;
  await persistRunNow(baselineRun, 'comparison-refusal-test-baseline');
  await removeQueueItemInternalNow(enqueued.queueItem.id, 'comparison-refusal-test-handoff');
  await backlog.markBacklogRunStarted(enqueued.queueItem, baselineRun);

  const comparisonRow = getQueueSnapshot().find(
    (row) => row.backlogItemId === created.item.id && row.launchCandidateId === 'cmp-1',
  );
  assert.ok(comparisonRow, 'baseline start materializes the comparison candidate queue row');

  const refusalReason =
    "Native execution requires this principal to own the configured native runner profile: current principal 'arthur' does not match configured native runner owner 'farm-automation'";
  mutateQueueItemForTests(comparisonRow.id, (record) => {
    record.status = 'cancelled';
    record.waitingReason = refusalReason;
    record.pendingBacklogRefusal = {
      backlogItemId: created.item.id,
      queueItemId: comparisonRow.id,
      launchPlanId: planId,
      launchCandidateId: 'cmp-1',
      reason: refusalReason,
    };
  });
  await persistQueueNow();

  // First restart replays pending refusal into the comparison candidate projection without re-enqueueing it.
  await loadQueue();
  await backlog.loadBacklog();
  const afterReplay = backlog.getBacklogItemSnapshot(created.item.id);
  const cmpProjection = afterReplay?.launchPlanState?.candidates.find(
    (candidate) => candidate.candidateId === 'cmp-1',
  );
  assert.equal(cmpProjection?.status, 'blocked');
  assert.equal(cmpProjection?.waitingReason, refusalReason);
  assert.equal(cmpProjection?.queueItemId, undefined);
  assert.equal(afterReplay?.status, 'needs-attention');
  assert.equal(
    listItems().some(
      (row) => row.backlogItemId === created.item.id && row.launchCandidateId === 'cmp-1',
    ),
    false,
    'refused comparison candidate must not be re-enqueued on replay',
  );

  // Second restart (after settled cancelled row is dropped) still must not re-materialize the blocked candidate.
  await loadQueue();
  await backlog.loadBacklog();
  assert.equal(
    listItems().some(
      (row) => row.backlogItemId === created.item.id && row.launchCandidateId === 'cmp-1',
    ),
    false,
    'blocked comparison candidate must remain suppressed until explicit retry',
  );
});

test('start-ref policy cancellation does not trigger backlog AUTH_FORBIDDEN refusal settlement', async (t) => {
  const backlog = await import('./store.js');
  backlog.initBacklogStore(() => {});
  const created = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Start-ref cancellation scope fixture',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  t.after(async () => {
    try {
      await backlog.deleteBacklogItem(created.item.id);
    } catch {
      // Already cleaned up.
    }
  });

  const enqueued = await backlog.enqueueBacklogItem(
    { itemId: created.item.id },
    {},
    { kind: 'principal', principalId: 'farm-automation' },
  );
  initDispatchQueue(
    () => {},
    async (_item, claim) => {
      assertQueueClaimHeld(claim, 'test-start-ref-scope');
      throw new StartRefPolicyError('startRef is not permitted for this lane');
    },
  );
  const fleet = readyFleetSlot('start-ref-scope-slot');
  setCachedFleetForTests({ ...fleet, slots: [...fleet.slots] });

  await tryDispatchNext();
  await flushPendingBacklogRefusals();

  assert.deepEqual(getPendingBacklogRefusals(), []);
  const row = getQueueSnapshot().find((candidate) => candidate.id === enqueued.queueItem.id);
  assert.equal(row?.status, 'cancelled');
  const unchangedBacklog = backlog.getBacklogItemSnapshot(created.item.id);
  assert.equal(unchangedBacklog?.status, 'queued');
  assert.equal(unchangedBacklog?.lastDispatchError, undefined);
  await backlog.deleteBacklogItem(created.item.id);
});

test('native-only runners fail fast at enqueue time with actionable native-owner mismatch', async (t) => {
  const prevOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const prevPosture = process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'farm-automation';
  delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
  t.after(() => {
    if (prevOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwner;
    if (prevPosture === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
    else process.env.FARMSLOT_NATIVE_OWNER_POSTURE = prevPosture;
  });

  const runner = makeNativeOnly(t, 'codex');
  // addItem fails fast for native-only runner even when transport is omitted.
  assert.throws(
    () =>
      addItem(
        {
          flowType: 'dev',
          project: 'farmslot-farm',
          ticketOrPr: 'NATIVE-ONLY-MISMATCH-1',
          runner,
          autoDispatch: false,
        },
        { kind: 'principal', principalId: 'arthur' },
      ),
    (err: unknown) =>
      err instanceof GatewayMethodError &&
      err.code === 'AUTH_FORBIDDEN' &&
      /current principal 'arthur' does not match configured native runner owner 'farm-automation'/.test(
        err.message,
      ),
  );
  assert.equal(listItems().length, 0);

  // Explicit tmux transport for a native-only runner is refused immediately.
  assert.throws(
    () =>
      addItem(
        {
          flowType: 'dev',
          project: 'farmslot-farm',
          ticketOrPr: 'NATIVE-ONLY-TMUX-1',
          runner,
          transport: 'tmux',
          autoDispatch: false,
        },
        { kind: 'principal', principalId: 'farm-automation' },
      ),
    /This agent requires native transport/,
  );

  // dispatch.queue.add surfaces the mismatch immediately before template/slot checks.
  await assert.rejects(
    runWithSessionOriginator(
      {
        id: 'arthur',
        subject: { type: 'person', displayName: 'Arthur' },
        roles: [{ role: 'admin', scope: { kind: 'global' } }],
      },
      () =>
        dispatchQueueAdd({
          flowType: 'dev',
          project: 'farmslot-farm',
          ticketOrPr: 'NATIVE-ONLY-RPC-MISMATCH',
          runner,
          mode: 'autonomous',
        }),
    ),
    (err: unknown) =>
      err instanceof GatewayMethodError &&
      err.code === 'AUTH_FORBIDDEN' &&
      /current principal 'arthur' does not match configured native runner owner 'farm-automation'/.test(
        err.message,
      ),
  );
  assert.equal(listItems().length, 0);

  // Matching configured owner succeeds and stamps effective native transport.
  const accepted = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'NATIVE-ONLY-OWNER-OK',
      runner,
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  assert.equal(accepted.transport, 'native');
  removeItem(accepted.id);

  // Antigravity supports both tmux and explicit native transport.
  const agyTmux = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'ANTIGRAVITY-TMUX-OK',
      runner: 'antigravity',
      transport: 'tmux',
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'arthur' },
  );
  assert.equal(agyTmux.transport, 'tmux');
  removeItem(agyTmux.id);

  const agyNative = addItem(
    {
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: 'ANTIGRAVITY-NATIVE-OK',
      runner: 'antigravity',
      transport: 'native',
      autoDispatch: false,
    },
    { kind: 'principal', principalId: 'farm-automation' },
  );
  assert.equal(agyNative.transport, 'native');
  removeItem(agyNative.id);
});
