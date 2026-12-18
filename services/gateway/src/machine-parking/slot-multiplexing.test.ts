import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  MachineParkRecord,
  MachinePauseRecoveryHandle,
  Run,
  SlotResource,
  SlotStatus,
} from '@farmslot/protocol';

import {
  addItem,
  countProjectActiveSlotsOnMachine,
  enqueueRestore,
  initDispatchQueue,
  listItems,
  resetDispatchQueueForTests,
  setQueueDispatchPressureCaptureForTests,
  setRestoreParkedRunExecutor,
  tryDispatchNext,
} from '../backlog/dispatch-queue.js';
import { createBacklogItem, initBacklogStore, loadBacklog } from '../backlog/store.js';
import { setCachedFleetForTests } from '../fleet/state.js';
import { gateParkResumeAcknowledgement } from '../methods/run/lifecycle-control.js';
import {
  CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS,
  consumeInheritedGateChoice,
  reconcileRunPosture,
  resolveEffectiveWaitPolicy,
} from '../run-engine/resource-posture.js';
import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';
import {
  resolveEffectivePosturePolicy,
  RunResourcePostureReconciler,
} from '../runtime-capabilities/posture.js';
import {
  activateWorkGraph,
  addWorkGraphEdge,
  addWorkGraphNode,
  createWorkGraph,
  getWorkGraph,
  hasActiveWorkGraphs,
  initWorkGraphStore,
  loadWorkGraphs,
  schedulerTick,
  setUpstreamObserverForTests,
  startWorkGraphBackgroundTick,
} from '../work-graph/store.js';

import {
  type MachineParkingDependencies,
  MachineParkingService,
  type ParkWorkspaceInspection,
} from './service.js';

const SYSTEM_ORIGINATOR = { kind: 'system' as const };
const PROJECT = 'farmslot-farm';
const MACHINE = 'laptop-1';

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'laptop-1-slot-1',
    machine: MACHINE,
    project: PROJECT,
    branch: 'main',
    agent: 'idle',
    status: 'ready',
    lifecycle: 'ready',
    enabled: true,
    health: { ssh: 'ok', tmux: 'ok' },
    currentRunId: null,
    currentTicket: null,
    currentFlowType: null,
    ...overrides,
  } as SlotStatus;
}

function cleanupRun(runId: string): void {
  const existing = getRun(runId);
  if (!existing) return;
  if (!['done', 'failed', 'cancelled'].includes(existing.status)) {
    updateRun(runId, { status: 'cancelled' });
  }
  deleteRun(runId);
}

function makeBacklog(title: string) {
  return createBacklogItem(
    {
      project: PROJECT,
      title,
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
      autoDispatch: true,
    },
    SYSTEM_ORIGINATOR,
  );
}

function makeFleet(slots: SlotStatus[], checkedAt = '2026-12-04T01:00:00.000Z') {
  return {
    checkedAt,
    slots,
    summary: {
      total: slots.length,
      ready: slots.filter((s) => s.lifecycle === 'ready').length,
      busy: slots.filter((s) => s.lifecycle === 'busy').length,
      held: slots.filter((s) => s.lifecycle === 'held').length,
      manual: slots.filter((s) => s.lifecycle === 'manual').length,
      disabled: slots.filter((s) => s.lifecycle === 'disabled').length,
      blocked: 0,
      warmCount: 0,
    },
  };
}

function makeRecoveryHandle(runId: string, slotId: string): MachinePauseRecoveryHandle {
  return {
    version: 1,
    runnerId: 'claude',
    contextId: `ctx-${runId}`,
    sessionId: `sess-${runId}`,
    sessionPath: `/tmp/${runId}.jsonl`,
    target: {
      target: `farmslot-${slotId}:main`,
      session: `farmslot-${slotId}`,
      window: 'main',
      paneId: '%1',
    },
    model: 'sonnet',
    runtimeDir: `/tmp/runtime-${slotId}`,
    capturedAt: '2026-12-04T00:00:00.000Z',
  };
}

function makeTestRun(overrides: Partial<Run> = {}): Run {
  const id = overrides.id ?? `run-${Math.random().toString(36).slice(2, 10)}`;
  const now = '2026-12-04T00:00:00.000Z';
  return {
    id,
    project: PROJECT,
    ticketOrPr: `TASK-${id.slice(-4)}`,
    flowType: 'dev',
    mode: 'autonomous',
    slotId: 'laptop-1-slot-1',
    branch: `work/${id}`,
    status: 'needs-decision',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'failed' },
    ],
    decisions: [
      {
        id: `dec-${id}`,
        type: 'result_decision',
        title: 'Review result decision',
        description: 'Approve or send back',
        actions: [{ id: 'accept-result', label: 'Accept', style: 'primary' }],
        createdAt: now,
      },
    ],
    metrics: { runner: 'claude', model: 'sonnet', nudgeCount: 0 },
    engineState: { generation: 2 },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Run;
}

function createParkingHarness(initialRuns: Run[], slotIds = ['laptop-1-slot-1']) {
  const runs = new Map(initialRuns.map((run) => [run.id, structuredClone(run)]));
  const slotOwners = new Map<string, string | null>(
    slotIds.map((slotId) => [slotId, initialRuns.find((run) => run.slotId === slotId)?.id ?? null]),
  );
  const workspaces = new Map<string, ParkWorkspaceInspection>(
    slotIds.map((slotId) => {
      const owner = slotOwners.get(slotId);
      const ownerRun = owner ? runs.get(owner) : undefined;
      return [
        slotId,
        {
          branch: ownerRun?.branch ?? 'main',
          headSha: `sha-${owner ?? 'main'}`,
          dirtyPaths: [],
        },
      ];
    }),
  );
  const branchTips = new Map<string, string>();
  for (const run of initialRuns) {
    if (run.branch) branchTips.set(run.branch, `sha-${run.id}`);
  }
  const runnerStates = new Map<string, 'running' | 'stopped' | 'unknown'>(
    initialRuns.map((run) => [run.id, 'running']),
  );
  const wipSnapshots = new Map<string, { wipRef: string; wipSha: string; baseSha: string }>();
  const queuedRestores: Array<{
    id: string;
    runId: string;
    project: string;
    machineId?: string;
    slotId?: string;
    trigger: string;
  }> = [];
  const freedEvents: string[] = [];

  const deps: MachineParkingDependencies = {
    now: () => '2026-12-04T01:00:00.000Z',
    operationId: () => `op-${Math.random().toString(36).slice(2, 8)}`,
    allRuns: () => [...runs.values()].map((r) => structuredClone(r)),
    getRun: (runId) => {
      const found = runs.get(runId);
      return found ? structuredClone(found) : undefined;
    },
    loadFleet: async () =>
      makeFleet(
        slotIds.map((slotId) =>
          makeSlot({
            slot: slotId,
            currentRunId: slotOwners.get(slotId) ?? null,
            lifecycle: slotOwners.get(slotId) ? 'busy' : 'ready',
            agent: slotOwners.get(slotId) ? 'working' : 'idle',
          }),
        ),
      ),
    updatePark: (runId, park) => {
      const current = runs.get(runId)!;
      const updated = { ...current, park: park ? structuredClone(park) : null };
      runs.set(runId, updated);
      return structuredClone(updated);
    },
    setRunSlot: (runId, slotId) => {
      const current = runs.get(runId)!;
      const updated = { ...current, slotId };
      runs.set(runId, updated);
      return structuredClone(updated);
    },
    sessionPortability: () => 'workspace',
    projectConfigs: async () => ({}),
    resolveSlotSession: async (slotId) => `farmslot-${slotId}`,
    pressureRejectedMachines: async () => new Set<string>(),
    persistRun: async () => {},
    writeIntentJournal: async () => {},
    deleteIntentJournal: async () => {},
    loadIntentJournals: async () => [],
    emit: async () => {},
    pressure: async () => undefined,
    observeResources: async () => [] as SlotResource[],
    capabilityStatus: async (slotId) => ({
      slotId,
      project: PROJECT,
      catalog: [],
      leases: [],
      events: [],
      proofPlans: {},
      checkedAt: '2026-12-04T01:00:00.000Z',
    }),
    releaseCapability: async () => ({
      ok: true,
      released: [],
      retained: [],
      failures: [],
      effects: [],
    }),
    acquireCapability: async () => {
      throw new Error('unexpected acquire');
    },
    inspectRunnerReload: async (run) => ({
      runnerId: run.metrics.runner ?? 'claude',
      supported: true,
    }),
    inspectParkWorkspace: async (run) => structuredClone(workspaces.get(run.slotId!)!),
    detachParkedWorkspace: async (run, expected) => {
      const ws = workspaces.get(run.slotId!)!;
      const hadDirty = ws.dirtyPaths.length > 0;
      ws.branch = null;
      ws.headSha = expected.headSha;
      ws.dirtyPaths = [];
      if (hadDirty) {
        const snapshot = {
          wipRef: `refs/farmslot/parked-wip/${run.id}`,
          wipSha: `wip-${run.id.padEnd(36, '0').slice(0, 36)}`,
          baseSha: expected.headSha,
        };
        wipSnapshots.set(run.id, snapshot);
        return snapshot;
      }
      return undefined;
    },
    reattachParkedWorkspace: async (run, workspace) => {
      const ws = workspaces.get(run.slotId!)!;
      ws.branch = workspace.branch;
      ws.headSha = workspace.baseSha ?? workspace.headSha;
      if (workspace.wipSha) {
        ws.dirtyPaths = [' M src/restored-wip.ts'];
        wipSnapshots.delete(run.id);
      }
    },
    freeSlotOwnership: async ({ slotId, runId }) => {
      if (slotOwners.get(slotId) !== runId) return false;
      slotOwners.set(slotId, null);
      return true;
    },
    claimSlotOwnership: async (run, slotId) => {
      if (slotOwners.get(slotId) && slotOwners.get(slotId) !== run.id) return false;
      slotOwners.set(slotId, run.id);
      return true;
    },
    preservedBranchTip: async (_run, workspace) => branchTips.get(workspace.branch) ?? null,
    inspectParkHost: async (_run, handle) => ({
      ok: true,
      disposition: 'exact',
      recoveryHandle: structuredClone(handle),
    }),
    rehostParkTarget: async (_run, handle) => ({
      ok: true,
      disposition: 'exact',
      recoveryHandle: structuredClone(handle),
    }),
    rebindAgentContextTarget: async () => {},
    recordParkRestoredPosture: async () => {},
    slotRow: async (slotId) => ({
      slot_epoch: 1,
      current_run_id: slotOwners.get(slotId) ?? null,
      lifecycle: slotOwners.get(slotId) ? 'busy' : 'ready',
    }),
    resolveRecoveryHandle: async (run) => makeRecoveryHandle(run.id, run.slotId!),
    inspectRecoveryHandle: async () => {},
    pauseRun: async () => {},
    resumeRun: async (runId) => {
      const current = runs.get(runId)!;
      const ack = gateParkResumeAcknowledgement(current, () => '2026-12-04T01:05:00.000Z');
      if (ack) return ack;
      const prev = current.engineState?.generation ?? 0;
      const next = prev + 1;
      current.engineState = { ...(current.engineState ?? {}), generation: next };
      return {
        run: structuredClone(current),
        previousGeneration: prev,
        generation: next,
        stepName: current.park?.prePauseCurrentStep?.name ?? 'monitor',
        status: current.status,
        acknowledgedAt: '2026-12-04T01:05:00.000Z',
      };
    },
    stopRunner: async (run) => {
      runnerStates.set(run.id, 'stopped');
    },
    reloadRunner: async (run, handle) => {
      runnerStates.set(run.id, 'running');
      return {
        sessionId: handle.sessionId,
        live: true,
        acknowledgement: {
          kind: 'structured',
          source: 'test',
          reason: 'reloaded',
        },
        acceptedAt: '2026-12-04T01:05:00.000Z',
      };
    },
    runnerRunning: async (run) => runnerStates.get(run.id) ?? 'stopped',
    stopResource: async () => ({ ok: true }),
    startResource: async () => ({ ok: true }),
    enqueueRestore: async (params) => {
      const existing = queuedRestores.find((entry) => entry.runId === params.runId);
      if (existing) return { id: existing.id };
      const id = `q-restore-${queuedRestores.length + 1}`;
      queuedRestores.push({ id, ...params });
      return { id };
    },
    onSlotFreed: (slotId) => {
      freedEvents.push(slotId);
    },
  };

  return {
    service: new MachineParkingService(deps),
    deps,
    runs,
    slotOwners,
    workspaces,
    branchTips,
    runnerStates,
    wipSnapshots,
    queuedRestores,
    freedEvents,
  };
}

// ─── Deliverable 1: needs-decision & blocked free-slot parking + WIP metadata ───

test('Deliverable 1: needs-decision and blocked runs park with free-slot, record WIP metadata, free slot, and restore cleanly', async () => {
  const needsDecisionRun = makeTestRun({
    id: 'run-nd-1',
    slotId: 'laptop-1-slot-1',
    status: 'needs-decision',
    branch: 'work/run-nd-1',
  });
  const blockedRun = makeTestRun({
    id: 'run-blk-1',
    slotId: 'laptop-1-slot-2',
    status: 'blocked',
    branch: 'work/run-blk-1',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running' },
    ],
  });
  const doneRun = makeTestRun({
    id: 'run-done-1',
    slotId: 'laptop-1-slot-3',
    status: 'done',
    branch: 'work/run-done-1',
  });
  const archivedRun = makeTestRun({
    id: 'run-arch-1',
    slotId: 'laptop-1-slot-4',
    status: 'needs-decision',
    archivedAt: '2026-12-04T00:30:00.000Z',
    branch: 'work/run-arch-1',
  });

  const ctx = createParkingHarness(
    [needsDecisionRun, blockedRun, doneRun, archivedRun],
    ['laptop-1-slot-1', 'laptop-1-slot-2', 'laptop-1-slot-3', 'laptop-1-slot-4'],
  );
  // Dirty working tree on the needs-decision run!
  ctx.workspaces.get('laptop-1-slot-1')!.dirtyPaths = [' M src/feature.ts', '?? src/helper.ts'];

  const preview = await ctx.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-nd-1', 'run-blk-1', 'run-done-1', 'run-arch-1'] },
  });

  const byId = new Map(preview.runs.map((r) => [r.runId, r]));
  assert.equal(byId.get('run-nd-1')?.eligibility.eligible, true);
  assert.equal(byId.get('run-blk-1')?.eligibility.eligible, true);
  assert.equal(byId.get('run-done-1')?.eligibility.eligible, false);
  assert.equal(byId.get('run-done-1')?.eligibility.code, 'STATUS_NOT_ELIGIBLE');
  assert.equal(byId.get('run-arch-1')?.eligibility.eligible, false);
  assert.equal(byId.get('run-arch-1')?.eligibility.code, 'STATUS_NOT_ELIGIBLE');

  // Execute release park for needs-decision + blocked.
  const execPreview = await ctx.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-nd-1', 'run-blk-1'] },
  });
  const executed = await ctx.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: execPreview.previewId,
    reviewedTargets: [
      { runId: 'run-nd-1', generation: 2 },
      { runId: 'run-blk-1', generation: 2 },
    ],
  });
  assert.equal(executed.ok, true);
  assert.equal(ctx.slotOwners.get('laptop-1-slot-1'), null, 'slot 1 freed for dispatch');
  assert.equal(ctx.slotOwners.get('laptop-1-slot-2'), null, 'slot 2 freed for dispatch');
  assert.deepEqual([...ctx.freedEvents].sort(), ['laptop-1-slot-1', 'laptop-1-slot-2']);

  const parkedNd = ctx.runs.get('run-nd-1')!;
  assert.equal(parkedNd.status, 'needs-decision', 'status preserved while parked');
  assert.equal(parkedNd.park?.phase, 'parked');
  assert.ok(parkedNd.park?.slotFreedAt);
  assert.equal(parkedNd.park?.preservedWorkspace?.wipRef, 'refs/farmslot/parked-wip/run-nd-1');
  assert.ok(parkedNd.park?.preservedWorkspace?.wipSha);
  assert.equal(parkedNd.park?.preservedWorkspace?.baseSha, 'sha-run-nd-1');
  assert.equal(ctx.workspaces.get('laptop-1-slot-1')?.branch, null);
  assert.deepEqual(ctx.workspaces.get('laptop-1-slot-1')?.dirtyPaths, []);

  // Restore both runs via restoreRun.
  const ndRestored = await ctx.service.restoreRun('run-nd-1');
  assert.equal(ndRestored.ok, true);
  assert.equal(ctx.slotOwners.get('laptop-1-slot-1'), 'run-nd-1');
  assert.equal(ctx.runs.get('run-nd-1')?.park?.phase, 'restored');
  assert.equal(ctx.runs.get('run-nd-1')?.park?.preservedWorkspace?.wipRef, undefined);
  assert.equal(ctx.workspaces.get('laptop-1-slot-1')?.branch, 'work/run-nd-1');
  assert.deepEqual(ctx.workspaces.get('laptop-1-slot-1')?.dirtyPaths, [' M src/restored-wip.ts']);

  const blkRestored = await ctx.service.restoreRun('run-blk-1');
  assert.equal(blkRestored.ok, true);
  assert.equal(ctx.runs.get('run-blk-1')?.park?.phase, 'restored');
  assert.equal(ctx.runs.get('run-blk-1')?.status, 'blocked');
});

test('Deliverable 1: operator-wait posture auto-parks needs-decision/blocked with waitPolicy free-slot and respects suppression + keep-for-validation override', async (t) => {
  const run = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-AUTOPARK',
    flowType: 'dev',
    slotId: 'laptop-1-slot-1',
    waitPolicy: 'free-slot',
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, { status: 'needs-decision', engineState: { generation: 4 } });

  const parkedCalls: string[] = [];
  const reconciler = new RunResourcePostureReconciler({
    getRun,
    updateRun,
    capabilityStatus: async (slotId) => ({
      slotId,
      project: PROJECT,
      catalog: [],
      leases: [],
      events: [],
      proofPlans: {},
      checkedAt: '2026-12-04T01:00:00.000Z',
    }),
    acquireCapabilities: async () => ({ ok: true, completed: 0, leases: [], cleanupFailures: [] }),
    releaseForPosture: async () => ({
      ok: true,
      released: [],
      retained: [],
      failures: [],
      effects: [],
    }),
    releaseRunTerminal: async () => ({
      ok: true,
      released: [],
      retained: [],
      failures: [],
      effects: [],
    }),
    stopWarmProviders: async () => ({ released: [], deferred: [], failures: [], effects: [] }),
    machineForSlot: async () => MACHINE,
    parkPreview: async () => ({
      previewId: 'prev-1',
      machine: MACHINE,
      mode: 'release',
      selector: { kind: 'include', runIds: [run.id] },
      createdAt: '2026-12-04T01:00:00.000Z',
      runs: [
        {
          runId: run.id,
          generation: 4,
          selected: true,
          slotId: 'laptop-1-slot-1',
          status: 'needs-decision',
          currentStep: null,
          eligibility: { eligible: true, code: 'ELIGIBLE_GATE_RELEASE_PAUSE', reason: 'ok' },
          slotDisposition: 'freed',
          recoveryPolicy: { kind: 'runner-session-reload', supported: true, runnerId: 'claude' },
          resourceManifest: {
            capturedAt: '2026-12-04T01:00:00.000Z',
            resources: [],
            capabilityLeases: [],
          },
        },
      ],
      eligibleCount: 1,
      rejectedCount: 0,
    }),
    parkExecute: async (params) => {
      parkedCalls.push(params.reviewedTargets[0]!.runId);
      return {
        ok: true,
        outcome: 'complete',
        operationId: params.operationId ?? 'op-1',
        machine: MACHINE,
        mode: 'release',
        records: [],
      };
    },
  });

  // 1. Entering operator-wait with waitPolicy: 'free-slot' auto-parks!
  const first = await reconcileRunPosture({ runId: run.id, boundary: 'operator-wait' }, reconciler);
  assert.equal(first.ok, true);
  assert.deepEqual(parkedCalls, [run.id]);

  // 2. After restore sets gateChoiceSuppressedForGeneration for current generation (4),
  //    re-entering operator-wait does NOT immediately re-park!
  updateRun(run.id, {
    park: null,
    resourcePosture: {
      ...getRun(run.id)!.resourcePosture!,
      posture: 'operator-wait',
      gateChoice: 'free-slot',
      gateChoiceSuppressedForGeneration: 4,
    },
  });
  const second = await reconcileRunPosture(
    { runId: run.id, boundary: 'operator-wait' },
    reconciler,
  );
  assert.equal(second.ok, true);
  assert.equal(second.result?.status.posture, 'operator-wait');
  assert.equal(parkedCalls.length, 1, 'suppressed once after restore');
  assert.equal(getRun(run.id)?.resourcePosture?.gateChoiceSuppressedForGeneration, undefined);

  // 3. Explicit gateChoice: 'keep-for-validation' overrides waitPolicy: 'free-slot'.
  const third = await reconcileRunPosture(
    { runId: run.id, boundary: 'operator-wait', gateChoice: 'keep-for-validation' },
    reconciler,
  );
  assert.equal(third.ok, true);
  assert.equal(third.result?.status.posture, 'active');
  assert.equal(parkedCalls.length, 1);

  // Ensure consumeInheritedGateChoice remains cleanly callable.
  assert.equal(consumeInheritedGateChoice(run.id), 'keep-for-validation');
});

// ─── Deliverable 2: Constrained-machine <= 2 slots auto-default precedence ───

test('Deliverable 2: resolveEffectiveWaitPolicy enforces full precedence matrix and <= 2 active slot default', () => {
  assert.equal(CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS, 2);

  // 1. Constrained machine (1 or 2 active slots) defaults to free-slot when nothing explicit is set.
  for (const count of [1, 2]) {
    const resolved = resolveEffectiveWaitPolicy({ projectActiveSlotCountOnMachine: count });
    assert.equal(resolved.waitPolicy, 'free-slot');
    assert.equal(resolved.constrainedDefaultApplied, true);
    assert.equal(resolved.source, 'framework-default');

    const policy = resolveEffectivePosturePolicy({
      posture: 'operator-wait',
      projectActiveSlotCountOnMachine: count,
      catalog: [],
      proofRequirements: [],
      capabilityIds: [],
    });
    assert.equal(policy.posture, 'parked');
  }

  // 2. >= 3 active slots keep existing framework default (not auto-parked).
  const wide = resolveEffectiveWaitPolicy({ projectActiveSlotCountOnMachine: 3 });
  assert.equal(wide.waitPolicy, undefined);
  assert.equal(wide.constrainedDefaultApplied, false);
  const widePolicy = resolveEffectivePosturePolicy({
    posture: 'operator-wait',
    projectActiveSlotCountOnMachine: 3,
    catalog: [],
    proofRequirements: [],
    capabilityIds: [],
  });
  assert.equal(widePolicy.posture, 'operator-wait');

  // 3. Unknown slot count (undefined) keeps existing framework default.
  assert.equal(resolveEffectiveWaitPolicy({}).waitPolicy, undefined);

  // 4. Explicit project posture overrides constrained-machine default.
  const projectRetention = resolveEffectiveWaitPolicy({
    projectPosture: { defaults: { 'operator-wait': 'retain' } },
    projectActiveSlotCountOnMachine: 1,
  });
  assert.equal(projectRetention.waitPolicy, undefined);
  assert.equal(projectRetention.source, 'project-default');
  assert.equal(projectRetention.constrainedDefaultApplied, false);

  const projectPolicy = resolveEffectiveWaitPolicy({
    projectPosture: { waitPolicy: 'minimize' },
    projectActiveSlotCountOnMachine: 1,
  });
  assert.equal(projectPolicy.waitPolicy, 'minimize');
  assert.equal(projectPolicy.source, 'project-default');

  // 5. Explicit run.waitPolicy overrides project posture AND constrained-machine default.
  const runOverride = resolveEffectiveWaitPolicy({
    runWaitPolicy: 'keep-for-validation',
    projectPosture: { waitPolicy: 'free-slot' },
    projectActiveSlotCountOnMachine: 1,
  });
  assert.equal(runOverride.waitPolicy, 'keep-for-validation');
  assert.equal(runOverride.source, 'run-dispatch');

  // 6. Explicit gate choice overrides EVERYTHING.
  const gateOverride = resolveEffectiveWaitPolicy({
    gateChoice: 'keep-for-validation',
    runWaitPolicy: 'free-slot',
    projectPosture: { waitPolicy: 'free-slot' },
    projectActiveSlotCountOnMachine: 1,
  });
  assert.equal(gateOverride.waitPolicy, 'keep-for-validation');
  assert.equal(gateOverride.source, 'gate-choice');

  // 7. 'project-default' gate choice defers down the precedence chain.
  const deferredToConstrained = resolveEffectiveWaitPolicy({
    gateChoice: 'project-default',
    projectActiveSlotCountOnMachine: 2,
  });
  assert.equal(deferredToConstrained.waitPolicy, 'free-slot');
  assert.equal(deferredToConstrained.constrainedDefaultApplied, true);

  // 8. suppressAutoFreeSlot suppresses constrained default & run waitPolicy:'free-slot' once,
  //    but explicit gateChoice:'free-slot' still works.
  assert.equal(
    resolveEffectiveWaitPolicy({
      projectActiveSlotCountOnMachine: 1,
      suppressAutoFreeSlot: true,
    }).waitPolicy,
    undefined,
  );
  assert.equal(
    resolveEffectiveWaitPolicy({
      runWaitPolicy: 'free-slot',
      suppressAutoFreeSlot: true,
    }).waitPolicy,
    undefined,
  );
  assert.equal(
    resolveEffectiveWaitPolicy({
      gateChoice: 'free-slot',
      suppressAutoFreeSlot: true,
    }).waitPolicy,
    'free-slot',
  );

  // 9. countProjectActiveSlotsOnMachine filters by project, machine, enabled, and non-missing.
  const slots: SlotStatus[] = [
    makeSlot({ slot: 's1', project: PROJECT, machine: MACHINE, enabled: true }),
    makeSlot({ slot: 's2', project: PROJECT, machine: MACHINE, enabled: true }),
    makeSlot({ slot: 's3', project: PROJECT, machine: MACHINE, enabled: false }),
    makeSlot({ slot: 's4', project: PROJECT, machine: MACHINE, missingFromPool: true }),
    makeSlot({ slot: 's5', project: 'other-proj', machine: MACHINE, enabled: true }),
    makeSlot({ slot: 's6', project: PROJECT, machine: 'other-host', enabled: true }),
  ];
  assert.equal(countProjectActiveSlotsOnMachine(slots, PROJECT, MACHINE), 2);
});

// ─── Deliverable 3: Deferred restore-pending priority lane ───

test('Deliverable 3: restore items sort ahead of fresh dispatches, deduplicate idempotently, and dispatch first when slot frees', async (t) => {
  await resetDispatchQueueForTests();
  t.after(async () => {
    setQueueDispatchPressureCaptureForTests(undefined);
    await resetDispatchQueueForTests();
  });

  const parkedRun = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-PARKED',
    flowType: 'dev',
    slotId: 'laptop-1-slot-1',
  });
  t.after(() => cleanupRun(parkedRun.id));
  updateRun(parkedRun.id, {
    status: 'needs-decision',
    park: {
      version: 1,
      operationId: 'op-park-1',
      previewId: 'prev-1',
      runId: parkedRun.id,
      generation: 1,
      machine: MACHINE,
      slotId: 'laptop-1-slot-1',
      mode: 'release',
      phase: 'parked',
      slotDisposition: 'freed',
      slotFreedAt: '2026-12-04T00:10:00.000Z',
      prePauseStatus: 'needs-decision',
      prePauseCurrentStep: null,
      resourceManifest: {
        capturedAt: '2026-12-04T00:10:00.000Z',
        resources: [],
        capabilityLeases: [],
      },
      recoveryHandle: makeRecoveryHandle(parkedRun.id, 'laptop-1-slot-1'),
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: '2026-12-04T00:10:00.000Z',
      updatedAt: '2026-12-04T00:10:00.000Z',
    } as MachineParkRecord,
  });

  // Add high-priority fresh dispatch items FIRST.
  const freshA = addItem(
    {
      project: PROJECT,
      flowType: 'dev',
      ticketOrPr: 'TASK-FRESH-1',
      priority: 1,
      autoDispatch: false,
    },
    SYSTEM_ORIGINATOR,
  );
  const freshB = addItem(
    {
      project: PROJECT,
      flowType: 'dev',
      ticketOrPr: 'TASK-FRESH-2',
      priority: 5,
      autoDispatch: false,
    },
    SYSTEM_ORIGINATOR,
  );

  // Enqueue deferred restore with LOWER numeric priority (20 > 1), verify it STILL sorts ahead of fresh dispatches!
  const restore1 = enqueueRestore(
    {
      runId: parkedRun.id,
      project: PROJECT,
      machineId: MACHINE,
      trigger: 'decision-resolved',
      priority: 20,
      autoDispatch: false,
    },
    SYSTEM_ORIGINATOR,
  );
  // Idempotent duplicate call returns the exact same queue item.
  const restoreDup = enqueueRestore(
    {
      runId: parkedRun.id,
      project: PROJECT,
      machineId: MACHINE,
      trigger: 'manual',
      priority: 20,
      autoDispatch: false,
    },
    SYSTEM_ORIGINATOR,
  );
  assert.equal(restoreDup.id, restore1.id);
  assert.equal(restore1.kind, 'restore');
  assert.equal(restore1.restoreRunId, parkedRun.id);
  assert.equal(restore1.restoreTrigger, 'decision-resolved');

  assert.deepEqual(
    listItems().map((item) => item.id),
    [restore1.id, freshA.id, freshB.id],
    'restore items always sort ahead of fresh dispatch items regardless of numeric priority',
  );

  // Wire queue with busy slot first -> nothing runs.
  const events: string[] = [];
  setCachedFleetForTests(
    makeFleet([
      makeSlot({
        slot: 'laptop-1-slot-1',
        currentRunId: 'run-busy',
        lifecycle: 'busy',
        agent: 'working',
      }),
    ]),
  );
  setQueueDispatchPressureCaptureForTests(
    () =>
      new Map([
        [
          MACHINE,
          {
            machine: MACHINE,
            mode: 'enforce' as const,
            outcome: 'admitted' as const,
            reason: 'healthy',
            state: 'green' as const,
            evidence: {
              machine: MACHINE,
              generation: `${MACHINE}|test|1|2026-12-04T01:00:00.000Z`,
              evaluatedAt: '2026-12-04T01:00:00.000Z',
              samples: [],
              consecutiveCriticalSamples: 0,
              requiredConsecutiveCriticalSamples: 3,
              staleAfterMs: 150_000,
              latestSampleAt: '2026-12-04T01:00:00.000Z',
            },
          },
        ],
      ]),
  );
  initDispatchQueue(
    () => {},
    async (item) => {
      events.push(`dispatch:${item.ticketOrPr}`);
    },
    async (item) => {
      events.push(`restore:${item.restoreRunId}`);
      updateRun(parkedRun.id, {
        park: { ...getRun(parkedRun.id)!.park!, phase: 'restored', slotFreedAt: undefined },
      });
      return { ok: true };
    },
  );

  await tryDispatchNext();
  assert.deepEqual(events, [], 'busy slot holds both restore and fresh dispatches');

  // Now free the slot -> restore MUST fire ahead of freshA!
  setCachedFleetForTests(
    makeFleet(
      [
        makeSlot({
          slot: 'laptop-1-slot-1',
          currentRunId: null,
          lifecycle: 'ready',
          agent: 'idle',
        }),
      ],
      '2026-12-04T01:01:00.000Z',
    ),
  );
  await tryDispatchNext();
  assert.deepEqual(events, [`restore:${parkedRun.id}`]);
  assert.deepEqual(
    listItems().map((item) => item.id),
    [freshA.id, freshB.id],
    'restore item removed after success while fresh dispatches remain queued',
  );
  setRestoreParkedRunExecutor(null);
});

test('Deliverable 3: machine.pause.restore queues deferred restore on RESTORE_SLOT_TAKEN instead of throwing', async () => {
  const parkedRun = makeTestRun({
    id: 'run-parked-busy',
    slotId: 'laptop-1-slot-1',
    status: 'needs-decision',
    branch: 'work/run-parked-busy',
  });
  const ctx = createParkingHarness([parkedRun], ['laptop-1-slot-1']);

  const parkPreview = await ctx.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-parked-busy'] },
  });
  await ctx.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: parkPreview.previewId,
    reviewedTargets: [{ runId: 'run-parked-busy', generation: 2 }],
  });

  // Another run now occupies the only slot!
  ctx.slotOwners.set('laptop-1-slot-1', 'run-successor');

  const restorePreview = await ctx.service.restore({
    machine: MACHINE,
    selector: { kind: 'include', runIds: ['run-parked-busy'] },
  });
  assert.equal(restorePreview.runs[0]?.eligibility.code, 'RESTORE_SLOT_TAKEN');

  const restoreExec = await ctx.service.restore({
    machine: MACHINE,
    selector: { kind: 'include', runIds: ['run-parked-busy'] },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-parked-busy', generation: 2 }],
  });

  assert.equal(restoreExec.ok, true);
  assert.equal(restoreExec.restored, false);
  assert.equal(restoreExec.restoreQueued, true);
  assert.equal(restoreExec.queueItemId, 'q-restore-1');
  assert.equal(ctx.queuedRestores.length, 1);
  assert.equal(ctx.queuedRestores[0]?.runId, 'run-parked-busy');
  assert.equal(ctx.queuedRestores[0]?.trigger, 'manual');

  const persisted = ctx.runs.get('run-parked-busy')!;
  assert.equal(persisted.park?.restorePending, true);
  assert.equal(persisted.park?.restoreQueueItemId, 'q-restore-1');
  assert.equal(persisted.park?.phase, 'parked');
});

// ─── Deliverable 4: Work Graph onFailure: 'isolate' | 'skip-dependents' + periodic tick ───

test('Deliverable 4: Work Graph onFailure isolate skips transitive dependents while sibling branches run to completion, then settles cleanly', async (t) => {
  await resetDispatchQueueForTests();
  initBacklogStore(() => {});
  initWorkGraphStore(() => {});
  await loadBacklog();
  await loadWorkGraphs();
  t.after(async () => {
    setUpstreamObserverForTests(null);
    await resetDispatchQueueForTests();
  });

  const bFail = await makeBacklog('Branch A root (fails)');
  const bDep1 = await makeBacklog('Branch A child');
  const bDep2 = await makeBacklog('Branch A grandchild');
  const bSib = await makeBacklog('Branch B sibling');

  const created = await createWorkGraph(
    { project: PROJECT, title: 'Overnight Isolate Graph', defaultFailurePolicy: 'isolate' },
    SYSTEM_ORIGINATOR,
  );
  const graphId = created.graph.graph.id;
  await addWorkGraphNode(
    { graphId, id: 'wn_fail', backlogItemId: bFail.item.id },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphNode(
    { graphId, id: 'wn_dep1', backlogItemId: bDep1.item.id },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphNode(
    { graphId, id: 'wn_dep2', backlogItemId: bDep2.item.id },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphNode({ graphId, id: 'wn_sib', backlogItemId: bSib.item.id }, SYSTEM_ORIGINATOR);
  await addWorkGraphEdge(
    { graphId, fromNodeId: 'wn_fail', toNodeId: 'wn_dep1', condition: { kind: 'family-done' } },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphEdge(
    { graphId, fromNodeId: 'wn_dep1', toNodeId: 'wn_dep2', condition: { kind: 'family-done' } },
    SYSTEM_ORIGINATOR,
  );

  await activateWorkGraph({ graphId }, SYSTEM_ORIGINATOR);

  // Create runs for wn_fail (fails!) and wn_sib (still running!).
  const failRun = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-FAIL',
    flowType: 'dev',
    workGraphId: graphId,
    workNodeId: 'wn_fail',
    backlogItemId: bFail.item.id,
  });
  const sibRun = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-SIB',
    flowType: 'dev',
    workGraphId: graphId,
    workNodeId: 'wn_sib',
    backlogItemId: bSib.item.id,
  });
  t.after(() => {
    cleanupRun(failRun.id);
    cleanupRun(sibRun.id);
  });

  updateRun(failRun.id, { status: 'failed', metrics: { ...failRun.metrics, outcome: 'failure' } });
  updateRun(sibRun.id, { status: 'monitoring' });

  await schedulerTick({ graphId });
  const mid = getWorkGraph({ graphId }).graph;
  assert.equal(mid.nodes.find((n) => n.id === 'wn_fail')?.status, 'failed');
  assert.equal(mid.nodes.find((n) => n.id === 'wn_dep1')?.status, 'skipped');
  assert.equal(mid.nodes.find((n) => n.id === 'wn_dep2')?.status, 'skipped');
  assert.match(
    mid.nodes.find((n) => n.id === 'wn_dep2')?.waitingOn[0]?.detail ?? '',
    /wn_fail/,
    'transitive skipped dependent names the failed upstream root',
  );
  assert.equal(mid.nodes.find((n) => n.id === 'wn_sib')?.status, 'running');
  // Graph MUST NOT halt to needs-attention while sibling branch is still running!
  assert.notEqual(mid.graph.status, 'needs-attention');

  // Now sibling completes -> graph settles cleanly to needs-attention (partial summary).
  updateRun(sibRun.id, { status: 'done', metrics: { ...sibRun.metrics, outcome: 'success' } });
  await schedulerTick({ graphId });
  const final = getWorkGraph({ graphId }).graph;
  assert.equal(final.nodes.find((n) => n.id === 'wn_sib')?.status, 'succeeded');
  assert.equal(final.graph.status, 'needs-attention');
});

test('Deliverable 4: Work Graph onFailure skip-dependents settles to done once independent branches finish', async (t) => {
  await resetDispatchQueueForTests();
  initBacklogStore(() => {});
  initWorkGraphStore(() => {});
  await loadBacklog();
  await loadWorkGraphs();
  t.after(async () => {
    await resetDispatchQueueForTests();
  });

  const bFail = await makeBacklog('Optional branch');
  const bDep = await makeBacklog('Optional follow-up');
  const bSib = await makeBacklog('Main branch');

  const created = await createWorkGraph(
    { project: PROJECT, title: 'Skip Dependents Graph', defaultFailurePolicy: 'skip-dependents' },
    SYSTEM_ORIGINATOR,
  );
  const graphId = created.graph.graph.id;
  await addWorkGraphNode(
    { graphId, id: 'wn_opt', backlogItemId: bFail.item.id },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphNode(
    { graphId, id: 'wn_opt_dep', backlogItemId: bDep.item.id },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphNode(
    { graphId, id: 'wn_main', backlogItemId: bSib.item.id },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphEdge(
    { graphId, fromNodeId: 'wn_opt', toNodeId: 'wn_opt_dep', condition: { kind: 'family-done' } },
    SYSTEM_ORIGINATOR,
  );
  await activateWorkGraph({ graphId }, SYSTEM_ORIGINATOR);

  const optRun = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-OPT',
    flowType: 'dev',
    workGraphId: graphId,
    workNodeId: 'wn_opt',
    backlogItemId: bFail.item.id,
  });
  const mainRun = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-MAIN',
    flowType: 'dev',
    workGraphId: graphId,
    workNodeId: 'wn_main',
    backlogItemId: bSib.item.id,
  });
  t.after(() => {
    cleanupRun(optRun.id);
    cleanupRun(mainRun.id);
  });

  updateRun(optRun.id, { status: 'failed', metrics: { ...optRun.metrics, outcome: 'failure' } });
  updateRun(mainRun.id, { status: 'done', metrics: { ...mainRun.metrics, outcome: 'success' } });
  await schedulerTick({ graphId });

  const final = getWorkGraph({ graphId }).graph;
  assert.equal(final.nodes.find((n) => n.id === 'wn_opt')?.status, 'failed');
  assert.equal(final.nodes.find((n) => n.id === 'wn_opt_dep')?.status, 'skipped');
  assert.equal(final.nodes.find((n) => n.id === 'wn_main')?.status, 'succeeded');
  assert.equal(final.graph.status, 'done');
});

test('Deliverable 4: periodic background tick skips idle state, unlocks external merged edges, and stops cleanly', async (t) => {
  let active = false;
  let ticks = 0;
  const handle = startWorkGraphBackgroundTick({
    intervalMs: 20,
    hasActiveGraphs: () => active,
    tick: async () => {
      ticks += 1;
    },
  });
  t.after(() => handle.stop());

  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(ticks, 0, 'no ticks fire when no active graphs exist');

  active = true;
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.ok(ticks >= 1, `expected >= 1 tick while active, got ${ticks}`);

  handle.stop();
  const countAfterStop = ticks;
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(ticks, countAfterStop, 'no ticks fire after stop()');

  // Verify observeExternal: true unlocks a merged-gated downstream node without manual clicks.
  await resetDispatchQueueForTests();
  initBacklogStore(() => {});
  initWorkGraphStore(() => {});
  await loadBacklog();
  await loadWorkGraphs();
  t.after(async () => {
    setUpstreamObserverForTests(null);
    await resetDispatchQueueForTests();
  });

  const b1 = await makeBacklog('Upstream PR');
  const b2 = await makeBacklog('Downstream after merge');
  const created = await createWorkGraph(
    { project: PROJECT, title: 'External Merge Tick' },
    SYSTEM_ORIGINATOR,
  );
  const graphId = created.graph.graph.id;
  await addWorkGraphNode({ graphId, id: 'wn_up', backlogItemId: b1.item.id }, SYSTEM_ORIGINATOR);
  await addWorkGraphNode({ graphId, id: 'wn_down', backlogItemId: b2.item.id }, SYSTEM_ORIGINATOR);
  await addWorkGraphEdge(
    { graphId, fromNodeId: 'wn_up', toNodeId: 'wn_down', condition: { kind: 'merged' } },
    SYSTEM_ORIGINATOR,
  );
  await activateWorkGraph({ graphId }, SYSTEM_ORIGINATOR);

  const upRun = createRun({
    project: PROJECT,
    ticketOrPr: 'TASK-UP',
    flowType: 'dev',
    workGraphId: graphId,
    workNodeId: 'wn_up',
    backlogItemId: b1.item.id,
  });
  t.after(() => cleanupRun(upRun.id));
  updateRun(upRun.id, {
    status: 'done',
    prNumber: 777,
    branch: 'feat/up-777',
    prState: 'OPEN',
    metrics: { ...upRun.metrics, outcome: 'success' },
  });

  let observerCalls = 0;
  setUpstreamObserverForTests(async (project, prNumber) => {
    observerCalls += 1;
    assert.equal(project, PROJECT);
    assert.equal(prNumber, 777);
    return {
      state: 'closed',
      merged: true,
      mergedAt: '2026-12-04T03:00:00.000Z',
      headRef: 'feat/up-777',
      sameRepo: true,
      url: 'https://github.com/example/repo/pull/777',
    };
  });

  assert.equal(hasActiveWorkGraphs(), true);
  await schedulerTick({ observeExternal: true });
  assert.equal(observerCalls, 1);
  const unlocked = getWorkGraph({ graphId }).graph;
  assert.equal(unlocked.edges[0]?.status, 'satisfied');
  assert.equal(unlocked.nodes.find((n) => n.id === 'wn_down')?.status, 'queued');
});

// ─── ADR-075 Phase 1 Exit Gate: 6 tasks multiplexed cleanly through 1 physical slot ───

test('ADR-075 Phase 1 Exit Gate: 6 queued/dependent tasks (dirty needs-decision park + isolated failure + deferred restore) complete through 1 physical slot', async (t) => {
  await resetDispatchQueueForTests();
  initBacklogStore(() => {});
  initWorkGraphStore(() => {});
  await loadBacklog();
  await loadWorkGraphs();
  t.after(async () => {
    setQueueDispatchPressureCaptureForTests(undefined);
    await resetDispatchQueueForTests();
  });

  // 1 physical slot on laptop-1 -> constrained-machine default resolves 'free-slot'.
  const singleSlot = makeSlot({ slot: 'laptop-1-slot-1' });
  assert.equal(countProjectActiveSlotsOnMachine([singleSlot], PROJECT, MACHINE), 1);
  assert.equal(
    resolveEffectiveWaitPolicy({ projectActiveSlotCountOnMachine: 1 }).waitPolicy,
    'free-slot',
  );

  // Build 6-node overnight Work Graph with onFailure: 'isolate':
  //   1. wn_wip (needs-decision with dirty WIP -> parks -> deferred restore -> succeeds)
  //   2. wn_fail -> 3. wn_fail_child -> 4. wn_fail_grandchild (fails -> transitive children skip)
  //   5. wn_sib1 (runs while wn_wip is parked; blocks wn_wip's immediate restore -> succeeds)
  //   6. wn_sib2 (queued behind wn_wip's higher-priority restore -> runs after wn_wip finishes -> succeeds)
  const items = await Promise.all([
    makeBacklog('Task 1 WIP Hold'),
    makeBacklog('Task 2 Failing Root'),
    makeBacklog('Task 3 Dependent Child'),
    makeBacklog('Task 4 Dependent Grandchild'),
    makeBacklog('Task 5 Sibling A'),
    makeBacklog('Task 6 Sibling B'),
  ]);
  const created = await createWorkGraph(
    {
      project: PROJECT,
      title: 'Single-Laptop 6-Task Overnight Batch',
      defaultFailurePolicy: 'isolate',
    },
    SYSTEM_ORIGINATOR,
  );
  const graphId = created.graph.graph.id;
  const nodeIds = [
    'wn_wip',
    'wn_fail',
    'wn_fail_child',
    'wn_fail_grandchild',
    'wn_sib1',
    'wn_sib2',
  ];
  for (let i = 0; i < nodeIds.length; i++) {
    await addWorkGraphNode(
      { graphId, id: nodeIds[i], backlogItemId: items[i]!.item.id },
      SYSTEM_ORIGINATOR,
    );
  }
  await addWorkGraphEdge(
    {
      graphId,
      fromNodeId: 'wn_fail',
      toNodeId: 'wn_fail_child',
      condition: { kind: 'family-done' },
    },
    SYSTEM_ORIGINATOR,
  );
  await addWorkGraphEdge(
    {
      graphId,
      fromNodeId: 'wn_fail_child',
      toNodeId: 'wn_fail_grandchild',
      condition: { kind: 'family-done' },
    },
    SYSTEM_ORIGINATOR,
  );

  // Set up 1-slot parking + dispatch loop.
  let slotOwner: string | null = null;
  const syncFleet = () => {
    setCachedFleetForTests(
      makeFleet(
        [
          makeSlot({
            slot: 'laptop-1-slot-1',
            currentRunId: slotOwner,
            lifecycle: slotOwner ? 'busy' : 'ready',
            agent: slotOwner ? 'working' : 'idle',
          }),
        ],
        '2026-12-04T02:00:00.000Z',
      ),
    );
  };
  syncFleet();
  setQueueDispatchPressureCaptureForTests(
    (machines) =>
      new Map(
        machines.map((machine) => [
          machine,
          {
            machine,
            mode: 'enforce' as const,
            outcome: 'admitted' as const,
            reason: 'healthy',
            state: 'green' as const,
            evidence: {
              machine,
              generation: `${machine}|test|1|2026-12-04T02:00:00.000Z`,
              evaluatedAt: '2026-12-04T02:00:00.000Z',
              samples: [],
              consecutiveCriticalSamples: 0,
              requiredConsecutiveCriticalSamples: 3,
              staleAfterMs: 150_000,
              latestSampleAt: '2026-12-04T02:00:00.000Z',
            },
          },
        ]),
      ),
  );

  const createdRuns = new Map<string, Run>();
  const dispatchOrder: string[] = [];

  initDispatchQueue(
    () => {},
    async (item) => {
      assert.equal(slotOwner, null, 'only 1 run may own the single slot at a time');
      const run = createRun({
        project: PROJECT,
        ticketOrPr: item.ticketOrPr,
        flowType: 'dev',
        slotId: 'laptop-1-slot-1',
        branch: `work/${item.workNodeId}`,
        workGraphId: item.workGraphId,
        workNodeId: item.workNodeId,
        backlogItemId: item.backlogItemId,
      });
      t.after(() => cleanupRun(run.id));
      slotOwner = run.id;
      createdRuns.set(item.workNodeId!, run);
      dispatchOrder.push(`start:${item.workNodeId}`);
      syncFleet();
    },
    async (item) => {
      assert.equal(slotOwner, null, 'restore claims the single slot only when free');
      const runId = item.restoreRunId!;
      slotOwner = runId;
      dispatchOrder.push(`restore:${getRun(runId)!.workNodeId}`);
      // Clear park and apply pending decision resolution -> complete run!
      updateRun(runId, {
        park: {
          ...getRun(runId)!.park!,
          phase: 'restored',
          slotFreedAt: undefined,
          restorePending: undefined,
          restoreQueueItemId: undefined,
        },
        status: 'done',
        metrics: { ...getRun(runId)!.metrics, outcome: 'success' },
      });
      // Release slot once task 1 completes!
      slotOwner = null;
      syncFleet();
      return { ok: true };
    },
  );

  // Activate graph -> root nodes (wn_wip, wn_fail, wn_sib1, wn_sib2) enqueue!
  await activateWorkGraph({ graphId }, SYSTEM_ORIGINATOR);
  // Wait for auto-dispatch of first item (wn_wip).
  await tryDispatchNext();
  const wipRun = createdRuns.get('wn_wip');
  assert.ok(wipRun, 'Task 1 claimed slot-1 first');

  // Task 1 enters needs-decision with dirty WIP -> parks & frees slot-1!
  updateRun(wipRun.id, {
    status: 'needs-decision',
    park: {
      version: 1,
      operationId: 'op-wip-park',
      previewId: 'prev-wip',
      runId: wipRun.id,
      generation: 1,
      machine: MACHINE,
      slotId: 'laptop-1-slot-1',
      mode: 'release',
      phase: 'parked',
      slotDisposition: 'freed',
      slotFreedAt: '2026-12-04T02:05:00.000Z',
      preservedWorkspace: {
        branch: 'work/wn_wip',
        headSha: 'sha-wip-base',
        detachedAt: '2026-12-04T02:05:00.000Z',
        wipRef: `refs/farmslot/parked-wip/${wipRun.id}`,
        wipSha: 'a'.repeat(40),
        baseSha: 'sha-wip-base',
      },
      prePauseStatus: 'needs-decision',
      prePauseCurrentStep: null,
      resourceManifest: {
        capturedAt: '2026-12-04T02:05:00.000Z',
        resources: [],
        capabilityLeases: [],
      },
      recoveryHandle: makeRecoveryHandle(wipRun.id, 'laptop-1-slot-1'),
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: '2026-12-04T02:05:00.000Z',
      updatedAt: '2026-12-04T02:05:00.000Z',
    },
  });
  slotOwner = null;
  syncFleet();

  // Task 2 (wn_fail) claims slot-1 and fails -> wn_fail_child + wn_fail_grandchild skip!
  await tryDispatchNext();
  const failRun = createdRuns.get('wn_fail');
  assert.ok(failRun, 'Task 2 claimed freed slot-1');
  updateRun(failRun.id, { status: 'failed', metrics: { ...failRun.metrics, outcome: 'failure' } });
  slotOwner = null;
  syncFleet();
  await schedulerTick({ graphId });
  assert.equal(
    getWorkGraph({ graphId }).graph.nodes.find((n) => n.id === 'wn_fail_child')?.status,
    'skipped',
  );
  assert.equal(
    getWorkGraph({ graphId }).graph.nodes.find((n) => n.id === 'wn_fail_grandchild')?.status,
    'skipped',
  );

  // Task 5 (wn_sib1) claims slot-1; while slot-1 is BUSY, operator resolves Task 1 -> queues deferred restore!
  await tryDispatchNext();
  const sib1Run = createdRuns.get('wn_sib1');
  assert.ok(sib1Run, 'Task 5 claimed slot-1');
  const restoreItem = enqueueRestore(
    {
      runId: wipRun.id,
      project: PROJECT,
      machineId: MACHINE,
      trigger: 'decision-resolved',
      pendingDecisionResolution: { decisionId: 'dec-1', actionId: 'accept-result' },
      autoDispatch: false,
    },
    SYSTEM_ORIGINATOR,
  );
  updateRun(wipRun.id, {
    park: { ...getRun(wipRun.id)!.park!, restorePending: true, restoreQueueItemId: restoreItem.id },
  });

  // Task 5 finishes and frees slot-1 -> restore MUST run AHEAD of queued Task 6 (wn_sib2)!
  updateRun(sib1Run.id, { status: 'done', metrics: { ...sib1Run.metrics, outcome: 'success' } });
  slotOwner = null;
  syncFleet();

  await tryDispatchNext();
  assert.equal(dispatchOrder.at(-1), 'restore:wn_wip', 'deferred restore preempts fresh Task 6');
  assert.equal(getRun(wipRun.id)?.status, 'done');

  // Finally Task 6 (wn_sib2) claims slot-1 and finishes!
  await tryDispatchNext();
  const sib2Run = createdRuns.get('wn_sib2');
  assert.ok(sib2Run, 'Task 6 claimed slot-1 after restore finished');
  updateRun(sib2Run.id, { status: 'done', metrics: { ...sib2Run.metrics, outcome: 'success' } });
  slotOwner = null;
  syncFleet();

  await schedulerTick({ graphId });
  const finalGraph = getWorkGraph({ graphId }).graph;
  assert.deepEqual(
    finalGraph.nodes.map((n) => [n.id, n.status]),
    [
      ['wn_wip', 'succeeded'],
      ['wn_fail', 'failed'],
      ['wn_fail_child', 'skipped'],
      ['wn_fail_grandchild', 'skipped'],
      ['wn_sib1', 'succeeded'],
      ['wn_sib2', 'succeeded'],
    ],
  );
  assert.equal(
    finalGraph.graph.status,
    'needs-attention',
    'graph settled cleanly only after all independent siblings finished',
  );
  assert.equal(listItems().length, 0, 'queue completely drained with zero stuck holds');
  assert.deepEqual(dispatchOrder, [
    'start:wn_wip',
    'start:wn_fail',
    'start:wn_sib1',
    'restore:wn_wip',
    'start:wn_sib2',
  ]);
});
