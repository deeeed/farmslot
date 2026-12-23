import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as promiseTimers from 'node:timers/promises';

import {
  type AppBindingMismatchPayload,
  pipelineStepsForRun,
  type PoolConfig,
  type PressureAdmissionDecision,
  type ProjectSlotSelectionConfig,
  type Run,
  type RunDecision,
  type SlotStatus,
} from '@farmslot/protocol';
import { sourceLockDigest } from '@farmslot/slot-config/sources';

import type { SafeIdleSlotResult } from '../run-lifecycle/safe-idle-slot.js';
import type { RunSlotSourcePlans } from '../sources/slot-planning.js';
import { sourceTestLock, sourceTestMaterialization } from '../sources/source.test-support.js';

await import('../runtime/mock-pty.test-support.js');
const { makeRun } = await import('./test-fixtures.js');
const store = await import('../runs/store.js');
const { activePrepareSlots } = await import('../core/native-worker-exclusion.js');
const { beginTerminalTeardown, endTerminalTeardown } =
  await import('./terminal-teardown-registry.js');
const fleet = await import('../fleet/state.js');
const core = await import('../core/index.js');
const branches = await import('../dispatch/branch-checkout.js');
const { registerDispatchPrRawReader } = await import('../dispatch/pr-raw-port.js');
const { registerRunEngineMethodPorts } = await import('./method-ports.js');
const { beginMachineDrain, cancelMachineDrain, machineDrainBlockers } =
  await import('../core/gateway-drain.js');

// Pool `app` per slot and the project's default app, for the app binding check (F306).
// The project default is served by the core/index mock below.
interface ProjectAppFixture {
  recipe?: { app?: string };
  apps?: string[];
}
const slotApps = new Map<string, string>();
let projectApps: ProjectAppFixture | undefined;
// A strict fleet read that fails, or pool files the last refresh could not read.
let fleetReadFailure = false;
// Runs that carry a dispatch preview's pressure admission and consume it at the claim.
let pressureRefs = false;
let fleetPoolErrors: Array<{ file: string; error: string }> | undefined;
const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async (id: string) => {
      if (id === cancelledHolder?.slotId)
        return { slotId: id, projectName: project, remoteRepo: '/fixture/repo' };
      const app = slotApps.get(id);
      return app ? { slotId: id, resourceVars: { app } } : config.loadSlotVars(id);
    },
  },
});

const project = 'example-terminal';
const branch = 'TAT-4137-feat-chart-native-order-management';
function candidate(slot: string, machine: string, slotBranch: string): SlotStatus {
  return {
    slot,
    machine,
    project,
    branch: slotBranch,
    platform: 'web',
    lifecycle: 'ready',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    phase: null,
    warm: true,
    health: { ssh: 'OK', device: '-', devserver: 'OK', cdp: 'OFF', fixtures: '4/8' },
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  };
}
const slots: SlotStatus[] = [
  {
    ...candidate('macpro-mmt-1', 'macpro', branch),
    health: {
      ssh: 'OK',
      device: '-',
      devserver: 'OK',
      cdp: 'OFF',
      fixtures: '2/8',
    },
  },
  candidate('macpro-mmt-2', 'macpro', 'TAT-4129-feat-add-resizable-panels-layout'),
  {
    ...candidate('macwork-mmt-1', 'macwork', 'DEV-MANUAL-000146-implementation'),
    lifecycle: 'held',
  },
  ...['macwork-mmt-2', 'macwork-mmt-3'].map(
    (id): SlotStatus => ({
      ...candidate(id, 'macwork', '-'),
      lifecycle: 'disabled',
      enabled: false,
    }),
  ),
  {
    ...candidate('mini-mmt-1', 'mini', 'TAT-4125-feat-add-account-wide-position-orders'),
    hostLoad: { cpuPercent: 95, memoryPercent: 90, diskPercent: 50, headroom: 'red' },
  },
];
let run: Run;
let nudgeCandidates: import('../methods/dispatch/preview.js').BranchAffinityNudgeCandidate[] = [];
let pickedSlot: string | undefined;
let expectedTarget: string | undefined = branch;
let pickerPayload: import('@farmslot/protocol').RunDecisionPayload | undefined;
const liveRows = new Map<string, Record<string, unknown>>();
let pressureDecisions = new Map<string, PressureAdmissionDecision>();
const loadWaits: number[] = [];
let afterLoadWait: (() => void | Promise<void>) | undefined;
mock.module('node:timers/promises', {
  namedExports: {
    ...promiseTimers,
    setTimeout: async (ms: number) => {
      loadWaits.push(ms);
      assert.ok(afterLoadWait, 'unexpected timer in slot selection');
      await afterLoadWait();
    },
  },
});
let expectedSlot = 'macpro-mmt-1';
const refreshedSlots: string[] = [];
let cancelledHolder: Run | undefined;
const originalSlots = structuredClone(slots);
const reclaims: string[] = [];
const repoProbes: string[] = [];
let repoAfterReclaim: string | null = null;
let repoProbeError: string | undefined;
let prHead = branch;
const claims: string[] = [];
const freshTeardowns: string[] = [];
let cardFreshTeardown: ((slotId: string) => void) | undefined;
let pools: PoolConfig[] = [];
let candidateSourcePlans: (() => RunSlotSourcePlans) | undefined;
const sourceAdmissions: string[] = [];
const finishedReclaims: string[] = [];
let finishedRefusal: string | undefined;
/** The refusal clears after it is thrown once. */
let finishedRefusalOnce = false;
/** Runs just before the refusal is thrown. */
let onFinishedRefusal: (() => void) | undefined;
let slotSelection: ProjectSlotSelectionConfig | undefined;
let affinitySlot: SlotStatus | undefined;
const archivedRuns = new Map<string, Run>();
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) =>
      id === run.id ? run : cancelledHolder?.id === id ? cancelledHolder : undefined,
    getAllRuns: () => (cancelledHolder ? [run, cancelledHolder] : [run]),
    // A finished run another run's selection waits on may already be archived.
    getRunWithArchived: async (id: string) =>
      id === run.id
        ? run
        : (archivedRuns.get(id) ?? (cancelledHolder?.id === id ? cancelledHolder : undefined)),
    listRuns: () => ({ runs: [], totalCount: 0 }),
    persistRunNow: async () => {},
    updateRunStep: (
      _id: string,
      name: string,
      patch: Partial<import('@farmslot/protocol').RunStep>,
    ) => {
      const step = run.steps.find((step) => step.name === name);
      assert.ok(step);
      Object.assign(step, patch);
      return run;
    },
    updateRun: (_id: string, patch: Partial<Run>) => Object.assign(run, patch),
  },
});
mock.module('../fleet/state.js', {
  namedExports: {
    ...fleet,
    loadFleetStatus: async (_force?: boolean, strict?: boolean) => {
      if (strict && fleetReadFailure) throw new Error('status file unreadable');
      return { slots, ...(fleetPoolErrors ? { poolErrors: fleetPoolErrors } : {}) };
    },
    loadProjectConfig: async () => null,
    loadProjectConfigs: async () => [{ name: project, defaultBranch: 'main', slotSelection }],
    loadPoolConfigs: async () => pools,
  },
});
const sourceRuntime = await import('../sources/runtime.js');
const withRunSources: typeof sourceRuntime.withRunSources = (current, operation, options) =>
  candidateSourcePlans ? operation() : sourceRuntime.withRunSources(current, operation, options);
mock.module('../sources/runtime.js', {
  namedExports: {
    ...sourceRuntime,
    planRunSourceSlots: (...args: Parameters<typeof sourceRuntime.planRunSourceSlots>) =>
      candidateSourcePlans
        ? Promise.resolve(candidateSourcePlans())
        : sourceRuntime.planRunSourceSlots(...args),
    admitRunSources: async (...args: Parameters<typeof sourceRuntime.admitRunSources>) => {
      if (!candidateSourcePlans) return sourceRuntime.admitRunSources(...args);
      assert.equal(args[0], run.id);
      assert.equal(args[1].slotId, expectedSlot);
      sourceAdmissions.push(args[1].nodeId);
    },
    withRunSources,
  },
});
// A second dispatch that claims this slot between our selection and our claim (F283).
let rivalClaim: { slot: string; rival: Run } | undefined;
let beforePreview: (() => void) | undefined;
function applyRivalClaim(id: string, holder: Run): void {
  cancelledHolder = holder;
  liveRows.set(id, { ...liveRows.get(id), current_run_id: holder.id, lifecycle: 'busy' });
  const slot = slots.find((slot) => slot.slot === id);
  assert(slot);
  slot.lifecycle = 'busy';
  slot.currentRunId = holder.id;
}
// The load-pin policy each selection pass ran under.
const previewPins: Array<boolean | undefined> = [];
// Slots whose occupancy hold must refuse the claim predicate instead of failing the test.
const heldClaims = new Set<string>();
const claim: typeof core.claimSlotStatusIf = async (id, predicate, fields) => {
  if (rivalClaim?.slot === id) {
    const { rival } = rivalClaim;
    rivalClaim = undefined;
    applyRivalClaim(id, rival);
    return { claimed: false, epoch: null };
  }
  const row: Record<string, unknown> = {
    slot: id,
    lifecycle: 'ready',
    phase: null,
    ...liveRows.get(id),
  };
  if (heldClaims.has(id) && !predicate(row)) return { claimed: false, epoch: null };
  assert.equal(predicate(row), true);
  claims.push(id);
  const epoch = (Number(row.slot_epoch) || 0) + 1;
  liveRows.set(id, { ...row, ...fields, slot_epoch: epoch });
  return { claimed: true, epoch };
};
mock.module('../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async (id: string) => {
      const slot = slots.find((entry) => entry.slot === id);
      return slot
        ? {
            current_run_id: slot.currentRunId ?? null,
            lifecycle: slot.lifecycle,
            phase: slot.phase,
            ...liveRows.get(id),
          }
        : null;
    },
    claimSlotStatusIf: claim,
    updateSlotStatus: async (id: string, fields: Record<string, unknown>) => {
      if (!('repo_blocker' in fields)) return;
      liveRows.set(id, { ...liveRows.get(id), ...fields });
      const slot = slots.find((entry) => entry.slot === id)!;
      slot.repoBlocker = typeof fields.repo_blocker === 'string' ? fields.repo_blocker : undefined;
    },
    loadProjectVars: async (...args: Parameters<typeof core.loadProjectVars>) => {
      const projectJson = projectApps ?? (cancelledHolder ? { default_branch: 'main' } : undefined);
      return projectJson ? { projectName: args[0], projectJson } : core.loadProjectVars(...args);
    },
  },
});
mock.module('../dispatch/branch-checkout.js', {
  namedExports: {
    ...branches,
    inspectReleasableBranchHolders: async () => new Set(),
    releaseBranchHolderForSelection: async () => {},
  },
});
registerDispatchPrRawReader(async (repo: string, number: number) => {
  assert.equal(repo, 'example-org/terminal');
  assert.equal(number, 210);
  return {
    prStateStdout: `OPEN\tfalse\tfalse\tfalse\t${prHead}`,
  };
});
const dispatchDomain = await import('../dispatch/index.js');
const scoring = await import('../dispatch/slot-scoring.js');
const { automaticSlotLoads, isPinnedSlotSelection } =
  await import('../dispatch/pressure-admission.js');
let freshPreview = false;
mock.module('../dispatch/index.js', {
  namedExports: {
    ...dispatchDomain,
    inspectReleasableBranchHolders: async () => new Set(),
    releaseBranchHolderForSelection: async () => {},
    findAffinitySlot: () => affinitySlot ?? null,
    selectBranchAffinityRefreshSlots: () => [],
    capturePressureAdmissionDecisionsLightweight: () => pressureDecisions,
    consumedPressureAdmissionRef: (
      ref: import('@farmslot/protocol').PressureAdmissionReference,
    ) => {
      if (!pressureRefs) throw new Error('unexpected pressure override');
      return { ...ref, consumedAt: new Date().toISOString() };
    },
    resolveExecutePressureOutcome: ({ decision }: { decision?: PressureAdmissionDecision }) => {
      // Enforced (green) admission only where a test models a pressure preview.
      assert.equal(
        decision?.state,
        pressureRefs && decision?.state === 'green' ? 'green' : 'disabled',
      );
      return { rejection: null, acceptedOverride: null };
    },
    PressureAdmissionRejectedError: class extends Error {},
  },
});
registerRunEngineMethodPorts({
  dispatchExecute: () => {
    throw new Error('unexpected worker dispatch');
  },
  nudgeDispatch: () => {
    throw new Error('unexpected nudge dispatch');
  },
  warmSessionHandoffDispatch: () => {
    throw new Error('unexpected warm dispatch');
  },
  refreshBranches: async (rows: SlotStatus[]) => {
    refreshedSlots.push(...rows.map((row) => row.slot));
  },
  collectBranchAffinityNudgeCandidates: async () => nudgeCandidates,
  prepareSlotForFreshReuse: async (id: string) => {
    // Only the wizard shortcut tears down under its fresh-reuse flag; a card's fresh has none.
    if (cardFreshTeardown) cardFreshTeardown(id);
    else assert.equal(run.engineState?.flags?.freshReuse, true);
    freshTeardowns.push(id);
  },
  verifyBranchAffinityNudgeStillEligible: () => {
    throw new Error('unexpected worker reuse');
  },
  dispatchPreview: async (params, options) => {
    assert.deepEqual(
      options?.candidateTemplate,
      run.engineState?.evalExperiment?.candidateTemplate,
    );
    if (!run.slotId) assert.equal(params.targetBranch, expectedTarget);
    beforePreview?.();
    previewPins.push(options?.automaticLoadPinned);
    if (freshPreview)
      return resolveDispatchPreviewFromFleet(
        { ...params, runner: 'codex', model: 'gpt-6.1-sol' },
        slots,
        undefined,
        { pressureDecisions, automaticLoadPinned: options?.automaticLoadPinned },
      );
    const selected = run.slotId
      ? slots.find((slot) => slot.slot === run.slotId)
      : scoring.findBestSlot(slots, project, {
          ...params,
          automaticLoads: automaticSlotLoads(
            pressureDecisions,
            undefined,
            options?.automaticLoadPinned ?? isPinnedSlotSelection(params),
          ),
        });
    if (run.slotId && selected) {
      const blocker = scoring.validateSlotForDispatch(selected, slots, params);
      if (blocker) throw new Error(`Slot ${selected.slot}: ${blocker}`);
    }
    assert.equal(selected?.slot, expectedSlot);
    return {
      preview: { slotId: selected!.slot, runner: 'codex', model: 'gpt-6.1-sol' },
      pressureAdmission: pressureDecisions.get(selected!.machine),
    } as import('@farmslot/protocol').DispatchPreviewResult;
  },
});
const policy = await import('./dispatch-policy.js');
const tracking = await import('../prepare/slot-tracking.js');
const { updateSlotStatus: recordSlotStatus } = await import('../core/index.js');
mock.module('../prepare/slot-tracking.js', {
  namedExports: {
    ...tracking,
    // The re-probe reads the default branch and saves the fresh verdict.
    reprobeSlotRepoBlocker: async (vars: { slotId: string }) => {
      assert.ok(reclaims.includes(vars.slotId), 'probe must follow reclaim and Git restore');
      assert.equal(slots.find((slot) => slot.slot === vars.slotId)?.lifecycle, 'ready');
      repoProbes.push(vars.slotId);
      if (repoProbeError) return { readable: false, error: repoProbeError };
      await recordSlotStatus(vars.slotId, { repo_blocker: repoAfterReclaim });
      return { readable: true, blocker: repoAfterReclaim };
    },
  },
});
const reclaim = await import('../run-lifecycle/cancelled-slot-reclaim.js');
mock.module('../run-lifecycle/cancelled-slot-reclaim.js', {
  namedExports: {
    ...reclaim,
    reclaimCancelledSlot: async (id: string, requester: string) => {
      const slot = slots.find((entry) => entry.slot === id);
      if (
        !slot?.currentRunId ||
        !cancelledHolder ||
        slot.currentRunId !== cancelledHolder?.id ||
        cancelledHolder.status !== 'cancelled' ||
        cancelledHolder.slotId !== id
      )
        return false;
      assert.equal(requester, run.id);
      reclaims.push(id);
      slot.lifecycle = 'ready';
      slot.phase = null;
      slot.currentRunId = null;
      return true;
    },
  },
});
const finished = await import('../run-lifecycle/finished-slot-reclaim.js');
mock.module('../run-lifecycle/finished-slot-reclaim.js', {
  namedExports: {
    ...finished,
    reclaimFinishedSlot: async (slotId: string) => {
      assert.deepEqual(claims, [], 'cleanup must finish before the incoming claim');
      finishedReclaims.push(slotId);
      if (finishedRefusal) {
        const message = finishedRefusal;
        if (finishedRefusalOnce) finishedRefusal = undefined;
        onFinishedRefusal?.();
        throw new Error(message);
      }
    },
  },
});
const safeIdle = await import('../run-lifecycle/safe-idle-slot.js');
const reuseOutcomes = new Map<string, SafeIdleSlotResult>();
const reuseCalls: string[] = [];
let defaultReuseOutcome: SafeIdleSlotResult = { kind: 'ready' };
let afterReuse: ((slotId: string) => void) | undefined;
const cleanSlots = new Set<string>();
let recoveryGate: Promise<void> | undefined;
mock.module('../run-lifecycle/safe-idle-slot.js', {
  namedExports: {
    ...safeIdle,
    cleanIdleSlot: async (slotId: string) => cleanSlots.has(slotId),
    reuseSafeIdleSlot: async (slotId: string) => {
      reuseCalls.push(slotId);
      afterReuse?.(slotId);
      await recoveryGate;
      return reuseOutcomes.get(slotId) ?? defaultReuseOutcome;
    },
  },
});
// Runs while a selected slot's claim is admitted, after the guard wait and before the claim.
let duringClaimAdmission: ((slotId: string) => void) | undefined;
const capabilities = await import('./slot-capability-requirements.js');
mock.module('./slot-capability-requirements.js', {
  namedExports: {
    ...capabilities,
    replaySlotCapabilityRequirements: async () => undefined,
    slotCapabilityCatalogs: async (
      ...args: Parameters<typeof capabilities.slotCapabilityCatalogs>
    ) => {
      // A claim reads one slot's catalog; selection reads the project's.
      const [slotIds] = args;
      if (slotIds.length === 1) duringClaimAdmission?.(slotIds[0]!);
      return capabilities.slotCapabilityCatalogs(...args);
    },
  },
});
// The previous run's cleanup, as the held-slot pass retries it.
let releaseCompleted: ((leaver: Run) => Promise<{ released: boolean }>) | undefined;
const releaseCompletedMock = async (leaver: Run) => {
  assert.ok(releaseCompleted, 'unexpected slot release');
  return releaseCompleted(leaver);
};
registerRunEngineMethodPorts({ releaseCompletedRunSlot: releaseCompletedMock });
const lifecycle = await import('../methods/run/lifecycle-control.js');
mock.module('../methods/run/lifecycle-control.js', {
  namedExports: {
    ...lifecycle,
    releaseCompletedRunSlot: releaseCompletedMock,
  },
});
const { resolveDispatchPreviewFromFleet } = await import('../methods/dispatch/preview.js');
const { nodeModelCatalogs } = await import('../runners/model-catalog.js');
const { executeFindSlotStep } = await import('./find-slot-step.js');
const { createEngineDecision } = await import('./engine-decisions.js');
const orchestrator = await import('./orchestrator.js');
mock.module('./orchestrator.js', {
  namedExports: {
    ...orchestrator,
    cancelRunEngine: () => {},
    isRunEngineDriven: () => false,
    bumpRunGeneration: () => {
      run.engineState = { ...run.engineState, generation: 1 };
      return 1;
    },
  },
});
const { runReplayStep } = await import('../methods/run/replay-step.js');

async function assertPickedSlotReplays(slotId: string): Promise<void> {
  // Round-trip the stored record before replay clears the resolved decisions.
  run = structuredClone(run);
  run.status = 'failed';
  run.steps = pipelineStepsForRun(run)!.map((name) => ({
    name,
    status: name === 'find-slot' ? 'failed' : 'pending',
  }));
  liveRows.clear();
  await runReplayStep({ runId: run.id, stepName: 'find-slot' }, () => {}, {
    startEngine: async () => {},
  });
  assert.equal(run.slotId, slotId);
  assert.equal(run.requestedSlotId, slotId);
}

function reset(flowType: Run['flowType'], ticketOrPr: string): void {
  slots.splice(0, slots.length, ...structuredClone(originalSlots));
  cancelledHolder = undefined;
  reclaims.length = 0;
  repoProbes.length = 0;
  repoAfterReclaim = null;
  repoProbeError = undefined;
  finishedReclaims.length = 0;
  finishedRefusal = undefined;
  finishedRefusalOnce = false;
  onFinishedRefusal = undefined;
  slotSelection = undefined;
  affinitySlot = undefined;
  run = makeRun({
    id: 'branch-match-fixture',
    project,
    flowType,
    ticketOrPr,
    status: 'slot-finding',
    slotId: null,
    branch: '',
    lane: 'production',
    variant: null,
    engineState: { generation: 0 },
    steps: [{ name: 'find-slot', status: 'running' }],
  });
  claims.length = 0;
  freshTeardowns.length = 0;
  cardFreshTeardown = undefined;
  pools = [];
  candidateSourcePlans = undefined;
  sourceAdmissions.length = 0;
  prHead = branch;
  pressureDecisions = new Map();
  loadWaits.length = 0;
  afterLoadWait = undefined;
  duringClaimAdmission = undefined;
  expectedSlot = 'macpro-mmt-1';
  refreshedSlots.length = 0;
  nudgeCandidates = [];
  pickedSlot = undefined;
  expectedTarget = branch;
  pickerPayload = undefined;
  reuseOutcomes.clear();
  defaultReuseOutcome = { kind: 'ready' };
  reuseCalls.length = 0;
  cleanSlots.clear();
  recoveryGate = undefined;
  freshPreview = false;
  afterReuse = undefined;
  liveRows.clear();
  rivalClaim = undefined;
  beforePreview = undefined;
  previewPins.length = 0;
  slotApps.clear();
  projectApps = undefined;
  fleetReadFailure = false;
  fleetPoolErrors = undefined;
  pressureRefs = false;
  archivedRuns.clear();
  releaseCompleted = undefined;
}
const context: Parameters<typeof executeFindSlotStep>[3] = {
  ...policy,
  broadcastFn: () => {},
  setRunFlags: () => {},
  requiresCollisionPrecheck: () => false,
  handleCollisionDecision: async () => 'create-new',
  createEngineDecision: async (_id, reason, _description, _actions, payload) => {
    pickerPayload = payload;
    assert.deepEqual(claims, [], 'the human decision must precede the slot claim');
    assert.deepEqual(finishedReclaims, [], 'stale checkout cleanup must wait for the human pick');
    if (!pickedSlot) throw new Error('unexpected all_stale slot picker');
    run.decisions.push({
      id: 'load-pick',
      type: `engine_${reason}`,
      title: 'Pick a slot',
      description: '',
      actions: [{ id: 'pick', label: 'Pick', style: 'primary' }],
      createdAt: new Date().toISOString(),
      resolvedAt: new Date().toISOString(),
      resolvedAction: 'pick',
      selectionData: { slotId: pickedSlot },
    });
    return 'pick';
  },
};

for (const unavailable of ['gone', 'busy'] as const) {
  test(
    `control: find-slot visibly refuses a ${unavailable} pin without choosing another slot`,
    { timeout: 2000 },
    async () => {
      reset('dev', 'PROJ-383');
      freshPreview = true;
      expectedTarget = undefined;
      run.slotId = unavailable === 'gone' ? 'missing-example-3' : slots[0]!.slot;
      if (unavailable === 'busy') {
        slots[0]!.lifecycle = 'busy';
        slots[0]!.phase = 'preparing';
      }
      const pinned = run.slotId;
      await assert.rejects(executeFindSlotStep(run.id, run, 0, context), {
        message:
          unavailable === 'gone'
            ? 'Slot missing-example-3 not found'
            : `Slot ${pinned}: Slot is busy (preparing)`,
      });
      assert.equal(run.slotId, pinned);
      assert.deepEqual(claims, []);
      assert.equal(pickerPayload, undefined);
    },
  );
}

for (const [flow, ticket] of [
  ['pr-complete', 'example-org/terminal#210'],
  ['fix-bug', 'TAT-4137'],
] as const) {
  test(`find-slot auto-picks the matching ${flow} branch before task creation`, async () => {
    reset(flow, ticket);
    assert.deepEqual(
      slots.filter(scoring.isFreeSlot).map((slot) => scoring.slotScore(slot)),
      [61, 61, 161],
    );
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
    assert.equal(result.outputs?.selectionMethod, 'scored');
    assert.deepEqual(result.outputs?.candidates, [
      { slotId: 'macpro-mmt-1', score: -89, cdpLive: false },
      { slotId: 'macpro-mmt-2', score: 61, cdpLive: false },
      { slotId: 'mini-mmt-1', score: 161, cdpLive: false },
    ]);
    assert.deepEqual(claims, ['macpro-mmt-1']);
  });
}
test('an unresolved PR head asks only when every free candidate has local work', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  prHead = '';
  for (const slot of slots)
    reuseOutcomes.set(slot.slot, { kind: 'local-work', reason: 'dirty files' });
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, context),
    /unexpected all_stale slot picker/,
  );
  assert.deepEqual(claims, []);
});

function heldCancelledRepo(pinned: boolean): SlotStatus {
  const slot = slots[0]!;
  cancelledHolder = makeRun({
    id: 'cancelled-blind-holder',
    project,
    slotId: slot.slot,
    status: 'cancelled',
  });
  slot.lifecycle = 'held';
  slot.phase = 'occupied';
  slot.currentRunId = cancelledHolder.id;
  slot.dispatchable = false;
  slot.repoBlocker =
    "origin fetch refspec (none) does not fetch default branch 'main' into refs/remotes/origin/main (single-branch clone?)";
  liveRows.set(slot.slot, { repo_blocker: slot.repoBlocker });
  run.allowedSlots = [slot.slot];
  if (pinned) run.slotId = slot.slot;
  return slot;
}

for (const pinned of [true, false]) {
  test(`production find-slot reclaims a cancelled holder for a ${pinned ? 'pinned' : 'capacity-limited unpinned'} run`, async () => {
    reset('fix-bug', 'TAT-4137');
    const slot = slots[0]!;
    cancelledHolder = makeRun({
      id: 'cancelled-holder',
      project,
      slotId: slot.slot,
      status: 'cancelled',
    });
    slot.lifecycle = 'held';
    slot.phase = 'occupied';
    slot.currentRunId = cancelledHolder.id;
    run.allowedSlots = [slot.slot];
    if (pinned) run.slotId = slot.slot;
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, slot.slot);
    assert.deepEqual(reclaims, [slot.slot], 'one demand cleanup');
    assert.deepEqual(claims, [slot.slot], 'claim uses the post-cleanup fleet');
  });

  test(`production find-slot re-probes a reclaimed blind repo with a stale blocker for a ${pinned ? 'pinned' : 'capacity-limited unpinned'} run`, async () => {
    reset('fix-bug', 'TAT-4137');
    const slot = heldCancelledRepo(pinned);

    const result = await executeFindSlotStep(run.id, run, 0, context);

    assert.equal(result.outputs?.selectedSlot, slot.slot);
    assert.deepEqual(reclaims, [slot.slot]);
    assert.deepEqual(repoProbes, [slot.slot]);
    assert.equal(liveRows.get(slot.slot)?.repo_blocker, null);
    assert.deepEqual(claims, [slot.slot]);
  });

  test(`production find-slot refuses a real repo blocker after reclaim for a ${pinned ? 'pinned' : 'capacity-limited unpinned'} run`, async () => {
    reset('fix-bug', 'TAT-4137');
    const slot = heldCancelledRepo(pinned);
    repoAfterReclaim = "repo has no default branch 'main'";

    await assert.rejects(
      executeFindSlotStep(run.id, run, 0, context),
      pinned
        ? /Slot repo cannot prepare: repo has no default branch/
        : /unexpected all_stale slot picker/,
    );

    assert.deepEqual(reclaims, [slot.slot]);
    assert.deepEqual(repoProbes, [slot.slot]);
    assert.equal(liveRows.get(slot.slot)?.repo_blocker, repoAfterReclaim);
    assert.deepEqual(claims, []);
    if (!pinned) {
      assert.ok(pickerPayload?.kind === 'slot_picker');
      assert.deepEqual(pickerPayload.candidates, []);
    }
  });
}

test('a failed repo re-probe after reclaim leaves the stored blocker and refuses selection', async () => {
  reset('fix-bug', 'TAT-4137');
  const slot = heldCancelledRepo(true);
  repoProbeError = 'probe output ended early';
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, context),
    /cannot re-probe reclaimed repo/,
  );
  assert.equal(liveRows.get(slot.slot)?.repo_blocker, slot.repoBlocker);
  assert.deepEqual(claims, []);
});

test('a repo blocker on a slot that was never reclaimed is refused without re-probing', async () => {
  reset('fix-bug', 'TAT-4137');
  const slot = slots[0]!;
  slot.repoBlocker = 'unrepaired repo';
  run.slotId = slot.slot;
  await assert.rejects(executeFindSlotStep(run.id, run, 0, context), /unrepaired repo/);
  assert.equal(slot.repoBlocker, 'unrepaired repo');
  assert.deepEqual(repoProbes, []);
  assert.deepEqual(reclaims, []);
  assert.deepEqual(claims, []);
});

test('a selected finished checkout is released before claim and write-task', async () => {
  reset('fix-bug', 'TAT-4137');
  run.slotId = slots[0]!.slot;
  slots[0]!.branch = 'fix/previous-finished-task';
  await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(finishedReclaims, [run.slotId]);
  assert.deepEqual(claims, [run.slotId]);
  assert.equal(run.taskFile, null, 'FIND_SLOT has not written the incoming task');
});

test('a refused finished checkout cleanup never claims the incoming run', async () => {
  reset('fix-bug', 'TAT-4137');
  run.slotId = slots[0]!.slot;
  finishedRefusal = 'UNMERGED_WORK:fix/previous:unpushed commit';
  await assert.rejects(executeFindSlotStep(run.id, run, 0, context), /UNMERGED_WORK/);
  assert.deepEqual(claims, []);
  assert.equal(run.taskFile, null);
});

test('a recovery running on the pinned slot is waited out, whatever refusal it caused', async (t) => {
  reset('fix-bug', 'TAT-4137');
  const slotId = slots[0]!.slot;
  run.slotId = slotId;
  t.after(() => activePrepareSlots.delete(slotId));
  // The automatic idle return holds the slot's guard; reclaim meets its eligibility refusal.
  finishedRefusal = `Finished slot ${slotId} cleanup refused: Slot is returning to idle`;
  finishedRefusalOnce = true;
  onFinishedRefusal = () => activePrepareSlots.add(slotId);
  afterLoadWait = () => {
    activePrepareSlots.delete(slotId);
  };
  await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(finishedReclaims, [slotId, slotId]);
  assert.deepEqual(claims, [slotId]);
  assert.ok(loadWaits.includes(5_000), 'the pin waited for the recovery to end');
});

test('a fenced recovery row on the pinned slot is waited out, without the guard', async () => {
  reset('fix-bug', 'TAT-4137');
  const slotId = slots[0]!.slot;
  run.slotId = slotId;
  finishedRefusal = `Finished slot ${slotId} cleanup refused: Slot is returning to idle`;
  finishedRefusalOnce = true;
  // A recovery this gateway did not start (one a crash left fenced): only its row shows.
  onFinishedRefusal = () =>
    liveRows.set(slotId, {
      workspace_recovery: { id: 'recovery-1' },
      lifecycle: 'busy',
      phase: 'releasing',
      current_run_id: null,
    });
  afterLoadWait = () => {
    liveRows.delete(slotId);
  };
  await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(finishedReclaims, [slotId, slotId]);
  assert.deepEqual(claims, [slotId]);
});

test('a rival that claimed the slot during reclaim makes the pin wait, not fail', async () => {
  reset('fix-bug', 'TAT-4137');
  const slotId = slots[0]!.slot;
  run.slotId = slotId;
  finishedRefusal = `Finished slot ${slotId} cleanup refused: Slot ownership changed; inspect again`;
  finishedRefusalOnce = true;
  // The rival's claim moved the epoch and still holds the slot.
  onFinishedRefusal = () => {
    cancelledHolder = makeRun({ id: 'rival', slotId, status: 'reviewing' });
    liveRows.set(slotId, { slot_epoch: 9, current_run_id: 'rival', lifecycle: 'busy' });
  };
  afterLoadWait = () => {
    cancelledHolder = undefined;
    liveRows.set(slotId, { slot_epoch: 10, current_run_id: null, lifecycle: 'ready' });
  };
  await executeFindSlotStep(run.id, run, 0, context);
  assert.ok(loadWaits.includes(5_000), 'the pin waited for the rival');
  assert.deepEqual(finishedReclaims, [slotId, slotId]);
  assert.deepEqual(claims, [slotId]);
});

test('a recovery that finished during reclaim sends the pin back: same epoch, new head', async () => {
  reset('fix-bug', 'TAT-4137');
  const slotId = slots[0]!.slot;
  run.slotId = slotId;
  finishedRefusal = `Finished slot ${slotId} cleanup refused: Slot ownership changed; inspect again`;
  finishedRefusalOnce = true;
  // No guard, no fenced row and no epoch move: only the reset checkout shows the recovery.
  onFinishedRefusal = () => liveRows.set(slotId, { head_sha: 'c'.repeat(40), branch: 'main' });
  afterLoadWait = () => {};
  await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(finishedReclaims, [slotId, slotId]);
  assert.deepEqual(claims, [slotId]);
});

test("reclaim's own failed recovery fails the pinned run with its reason, not a conflict", async () => {
  reset('fix-bug', 'TAT-4137');
  const slotId = slots[0]!.slot;
  run.slotId = slotId;
  finishedRefusal = `Finished slot ${slotId} cleanup refused: Recovery verify: fixtures failed`;
  // The recovery this reclaim ran failed after its mark: held, with its marker and a new head.
  onFinishedRefusal = () =>
    liveRows.set(slotId, {
      lifecycle: 'held',
      phase: 'occupied',
      held_reason: 'Recovery verify: fixtures failed',
      workspace_recovery: { id: 'own-failed-recovery' },
      head_sha: 'f'.repeat(40),
    });
  // Only reclaim's own error says "cleanup refused"; the held slot's later refusal does not.
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, context),
    /cleanup refused: Recovery verify: fixtures failed/,
  );
  assert.deepEqual(finishedReclaims, [slotId]);
  assert.deepEqual(claims, []);
});

test('the same refusal with no recovery running still fails the run', async () => {
  reset('fix-bug', 'TAT-4137');
  run.slotId = slots[0]!.slot;
  finishedRefusal = `Finished slot ${run.slotId} cleanup refused: Slot is returning to idle`;
  await assert.rejects(executeFindSlotStep(run.id, run, 0, context), /returning to idle/);
  assert.deepEqual(claims, []);
});

test('skip-prepare retains its selected checkout without finished-run release', async () => {
  reset('fix-bug', 'TAT-4137');
  run.slotId = slots[0]!.slot;
  run.engineState = { generation: 0, flags: { skipPrepare: true } };
  await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(finishedReclaims, []);
  assert.deepEqual(claims, [run.slotId]);
});

function loadDecision(machine: string, cpu: number): PressureAdmissionDecision {
  const collectedAt = new Date().toISOString();
  return {
    outcome: 'admitted',
    machine,
    state: 'disabled',
    enforced: false,
    evidence: {
      machine,
      generation: 'current',
      evaluatedAt: collectedAt,
      samples: [{ collectedAt, cpu, memory: 0.4, disk: 0.4, load1: 2.11, critical: false }],
      consecutiveCriticalSamples: 0,
      requiredConsecutiveCriticalSamples: 3,
      staleAfterMs: 150000,
      latestSampleAt: collectedAt,
    },
  };
}

test('find-slot avoids overloaded allowed nodes and records the load decision before write-task', async () => {
  reset('fix-bug', 'TAT-4137');
  for (const row of slots) {
    row.branch = 'main';
    row.lifecycle = 'ready';
    row.agent = 'idle';
  }
  slots[0]!.branch = branch;
  pressureDecisions = new Map([
    ['macpro', loadDecision('macpro', 0.95)],
    ['macwork', loadDecision('macwork', 0.6)],
    ['mini', loadDecision('mini', 0.2)],
  ]);
  expectedSlot = 'macwork-mmt-1';
  run.allowedSlots = ['macpro-mmt-1', expectedSlot];
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, expectedSlot);
  assert.match(String(result.outputs?.selectionReason), /CPU idle 40\.00% >= 15\.00%/);
  assert.match(
    JSON.stringify(run.steps.find((step) => step.name === 'find-slot')?.inputs),
    /CPU idle 5\.00% < 15\.00%.*skipped/,
  );
  assert.deepEqual(refreshedSlots, [expectedSlot], 'do not probe overloaded or disallowed slots');
  assert.deepEqual(claims, [expectedSlot]);
  assert.equal(run.taskFile, null);
});

test('find-slot queues an all-overloaded allowlist until an allowed node cools', async (t) => {
  reset('fix-bug', 'TAT-4137');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  pressureDecisions = new Map([['macpro', loadDecision('macpro', 0.95)]]);
  run.allowedSlots = ['macpro-mmt-1', 'macpro-mmt-2'];
  afterLoadWait = () => {
    const step = run.steps.find((step) => step.name === 'find-slot')!;
    assert.ok(step.queuedSince);
    assert.match(String(step.inputs?.hostLoadWaitReason), /CPU idle 5\.00% < 15\.00%/);
    assert.deepEqual(claims, []);
    assert.deepEqual(refreshedSlots, []);
    assert.equal(run.taskFile, null);
    now += 5_000;
    pressureDecisions.set('macpro', loadDecision('macpro', 0.4));
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
  assert.deepEqual(loadWaits, [5_000]);
  assert.deepEqual(claims, ['macpro-mmt-1']);
  assert.equal(run.steps[0]!.queuedMs, 5_000);
  assert.equal(run.steps[0]!.queuedSince, undefined);
});

for (const pin of ['allowlist', 'slot'] as const) {
  // A lost wake never resumes (the load wait never times out), so the timeout fails the test.
  test(
    `find-slot waits for a draining node's sole ${pin} pin and wakes when the drain ends`,
    { timeout: 2000 },
    async (t) => {
      reset('fix-bug', 'TAT-4137');
      if (pin === 'slot') {
        run.slotId = 'macpro-mmt-1';
        freshPreview = true;
        expectedTarget = undefined;
      } else run.allowedSlots = ['macpro-mmt-1'];
      beginMachineDrain('macpro', { reason: 'deploy' }, undefined);
      t.after(() => cancelMachineDrain('macpro'));
      afterLoadWait = async () => {
        const step = run.steps.find((step) => step.name === 'find-slot')!;
        assert.match(String(step.inputs?.hostLoadWaitReason), /Machine macpro is draining/);
        assert.deepEqual(claims, [], 'nothing is claimed on a draining node');
        assert.deepEqual(reuseCalls, [], 'a draining slot is waited for, never refused as unsafe');
        // The load wait never times out here: only the drain ending can resume selection.
        setImmediate(() => cancelMachineDrain('macpro'));
        await new Promise(() => {});
      };
      const result = await executeFindSlotStep(run.id, run, 0, context);
      assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
      assert.deepEqual(loadWaits, [5_000]);
      assert.deepEqual(claims, ['macpro-mmt-1']);
    },
  );
}

for (const change of ['cancel', 'pause', 'replay'] as const) {
  test(`find-slot stops its load wait after ${change} without claiming a slot`, async () => {
    reset('fix-bug', 'TAT-4137');
    pressureDecisions = new Map([['macpro', loadDecision('macpro', 0.95)]]);
    run.allowedSlots = ['macpro-mmt-1', 'macpro-mmt-2'];
    afterLoadWait = () => {
      if (change === 'replay') run.engineState!.generation = 1;
      else run.status = change === 'cancel' ? 'cancelled' : 'paused';
    };
    await assert.rejects(executeFindSlotStep(run.id, run, 0, context), /changed while waiting/);
    assert.deepEqual(loadWaits, [5_000]);
    assert.deepEqual(claims, []);
    assert.deepEqual(refreshedSlots, []);
  });
}

test('find-slot wakes when a cool allowed slot becomes free while the original node stays hot', async () => {
  reset('fix-bug', 'TAT-4137');
  const newlyFree = slots[2]!;
  newlyFree.lifecycle = 'busy';
  newlyFree.agent = 'working';
  newlyFree.branch = 'main';
  pressureDecisions = new Map([
    ['macpro', loadDecision('macpro', 0.95)],
    ['macwork', loadDecision('macwork', 0.4)],
  ]);
  run.allowedSlots = [slots[0]!.slot, newlyFree.slot];
  expectedSlot = newlyFree.slot;
  afterLoadWait = () => {
    assert.equal(loadWaits.length, 1, 'selection must notice the newly free allowed capacity');
    assert.deepEqual(claims, []);
    newlyFree.lifecycle = 'ready';
    newlyFree.agent = 'idle';
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, newlyFree.slot);
  assert.deepEqual(claims, [newlyFree.slot]);
  assert.deepEqual(loadWaits, [5_000]);
  assert.deepEqual(refreshedSlots, [newlyFree.slot]);
});

for (const alternateStaysCool of [true, false]) {
  test(`find-slot queues a final-preview load change and ${alternateStaysCool ? 'reselects a cool allowed slot' : 'waits until an allowed node cools'}`, async () => {
    reset('dev', 'TAT-3216');
    const first = slots[0]!;
    const alternate = slots[2]!;
    first.branch = alternate.branch = 'main';
    alternate.lifecycle = 'ready';
    alternate.agent = 'idle';
    run.allowedSlots = [first.slot, alternate.slot];
    expectedTarget = undefined;
    expectedSlot = alternateStaysCool ? alternate.slot : first.slot;
    freshPreview = true;
    pressureDecisions = new Map([
      [first.machine, loadDecision(first.machine, 0.2)],
      [alternate.machine, loadDecision(alternate.machine, 0.4)],
    ]);
    afterReuse = () => {
      afterReuse = undefined;
      // Safe reuse awaits remote checks; load may cross the limit before final preview.
      pressureDecisions.set(first.machine, loadDecision(first.machine, 0.95));
      if (!alternateStaysCool)
        pressureDecisions.set(alternate.machine, loadDecision(alternate.machine, 0.97));
    };
    afterLoadWait = () => {
      assert.equal(loadWaits.length, 1);
      assert.deepEqual(claims, [], 'overloaded selection must never claim a slot');
      if (!alternateStaysCool)
        pressureDecisions.set(first.machine, loadDecision(first.machine, 0.2));
    };
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, expectedSlot);
    assert.deepEqual(loadWaits, [5_000]);
    assert.deepEqual(reuseCalls, [first.slot, expectedSlot]);
    assert.deepEqual(claims, [expectedSlot]);
    assert.deepEqual(run.allowedSlots, [first.slot, alternate.slot]);
  });
}

test('find-slot replans a recovered same-ref source while the original node stays hot', async () => {
  reset('fix-bug', 'TAT-4137');
  const hot = slots[0]!;
  const cool = slots[2]!;
  cool.lifecycle = 'ready';
  cool.branch = 'main';
  run.allowedSlots = [hot.slot, cool.slot];
  expectedSlot = cool.slot;
  pressureDecisions = new Map([
    [hot.machine, loadDecision(hot.machine, 0.95)],
    [cool.machine, loadDecision(cool.machine, 0.4)],
  ]);
  const lockFor = (nodeId?: string) => {
    const { digest, ...content } = sourceTestLock(nodeId, run.id);
    const rebound = {
      ...content,
      context: { ...content.context, project },
      packBindings: { [project]: content.packBindings.demo! },
    };
    const lock = { ...rebound, digest: sourceLockDigest(rebound) };
    assert.notEqual(lock.digest, digest);
    return lock;
  };
  const lock = lockFor();
  run.sourcePlan = {
    state: 'planned',
    lock,
    workerLock: lock,
    bindings: [lock.packBindings[project]!],
  };
  const originalPlan = structuredClone(run.sourcePlan);
  let recovered = false;
  let plans = 0;
  candidateSourcePlans = () => {
    plans++;
    return new Map(
      [hot, cool].map((slot) => [
        slot.slot,
        slot === cool && !recovered
          ? { refusal: 'Source main is temporarily unavailable' }
          : {
              run,
              params: { project, flowType: run.flowType, ticketOrPr: run.ticketOrPr },
              sources: {
                project,
                pack: lock.packBindings[project]!,
                packs: lock.packBindings,
                materialization: sourceTestMaterialization(lockFor(slot.machine), 'gateway'),
              },
              projectConfigs: { [project]: { defaultBranch: 'main' } },
            },
      ]),
    );
  };
  pools = [hot, cool].map((slot) => ({
    machine: slot.machine,
    project,
    platform: 'web',
    os: 'test',
    host: slot.machine,
    sshUser: 'fixture',
    slots: [
      {
        id: slot.slot,
        enabled: true,
        mode: 'dispatch',
        project,
        repo: '/fixture/repo',
        session: slot.slot,
      },
    ],
  }));
  afterLoadWait = () => {
    assert.equal(loadWaits.length, 1, 'recovered source must be replanned on the next poll');
    assert.deepEqual(claims, []);
    recovered = true;
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, cool.slot);
  assert.equal(plans, 2);
  assert.deepEqual(claims, [cool.slot]);
  assert.deepEqual(sourceAdmissions, [cool.machine]);
  assert.deepEqual(loadWaits, [5_000]);
  assert.deepEqual(
    run.sourcePlan,
    originalPlan,
    'recovery does not require selecting a new source',
  );
  assert.match(String(result.inputs?.hostLoadWaitReason), /CPU idle 5\.00% < 15\.00%/);
});

test('an operator affinity-card pick retains explicit pressure policy on an overloaded alternative', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  const warm = slots[2]!;
  warm.lifecycle = 'busy';
  warm.agent = 'working';
  warm.branch = branch;
  const hot = slots[0]!;
  hot.branch = 'main';
  pressureDecisions = new Map([
    ['macpro', loadDecision('macpro', 0.95)],
    ['macwork', loadDecision('macwork', 0.4)],
  ]);
  pickedSlot = hot.slot;
  run.allowedSlots = [hot.slot, warm.slot];
  nudgeCandidates = [
    {
      slot: warm,
      uncommittedCount: 0,
      uncommittedFiles: [],
      nudgeCount: 0,
      ctxPct: null,
      prMatchKind: 'branch-slug',
      riskFlags: [],
      canNudge: false,
    },
  ];
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, hot.slot);
  assert.equal(result.outputs?.selectionMethod, 'human-override');
  assert.deepEqual(claims, [hot.slot]);
});

test(
  'Kill & dispatch fresh on an open affinity card waits out a drain on its node, then counts',
  { timeout: 2000 },
  async (t) => {
    reset('pr-complete', 'example-org/terminal#210');
    const warm = slots[2]!;
    Object.assign(warm, { lifecycle: 'busy', agent: 'working', branch });
    pressureDecisions.set(warm.machine, loadDecision(warm.machine, 0.2));
    // Skip-prepare keeps the finished-checkout cleanup, covered on its own above, off this path.
    run.engineState!.flags = { skipPrepare: true };
    nudgeCandidates = [
      {
        slot: warm,
        uncommittedCount: 0,
        uncommittedFiles: [],
        nudgeCount: 0,
        ctxPct: null,
        prMatchKind: 'branch-slug',
        riskFlags: [],
        canNudge: false,
      },
    ];
    t.after(() => cancelMachineDrain(warm.machine));
    const census: string[][] = [];
    cardFreshTeardown = () =>
      census.push(machineDrainBlockers(warm.machine).map((b) => `${b.runId}:${b.step}`));
    const step = run.steps.find((s) => s.name === 'find-slot')!;
    let onHeld = () => {};
    const held = new Promise<void>((resolve) => {
      onHeld = resolve;
    });
    const finding = executeFindSlotStep(run.id, run, 0, {
      ...context,
      // The hold announces itself through the run-update broadcast.
      broadcastFn: (event, payload) => {
        if (/Held until drain ends/.test(String(step.detail))) onHeld();
        context.broadcastFn(event, payload);
      },
      createEngineDecision: async (_id, reason) => {
        assert.equal(reason, 'branch_affinity_nudge');
        // The node starts draining while the card waits for the operator.
        beginMachineDrain(warm.machine, { reason: 'deploy' }, undefined);
        return 'fresh';
      },
    });
    // Selection that settles without holding fails here instead of waiting out the timeout.
    await Promise.race([
      held,
      finding.then(() => assert.fail('find-slot settled without holding for the drain')),
    ]);
    assert.deepEqual(freshTeardowns, [], 'the draining slot is never torn down');
    assert.deepEqual(claims, [], 'the draining slot is not claimed');
    cancelMachineDrain(warm.machine);
    const result = await finding;
    assert.equal(result.outputs?.selectedSlot, warm.slot);
    assert.deepEqual(freshTeardowns, [warm.slot]);
    assert.deepEqual(census, [[`${run.id}:find-slot`]], 'the teardown counts in the drain census');
    assert.deepEqual(machineDrainBlockers(warm.machine), [], 'and leaves it once settled');
  },
);

for (const card of ['affinity', 'slot-picker'] as const) {
  test(`an operator ${card} pick persists the same slot through find-slot replay`, async () => {
    reset(card === 'affinity' ? 'pr-complete' : 'dev', 'example-org/terminal#210');
    run.requestedSlotId = null;
    expectedTarget = card === 'affinity' ? branch : undefined;
    pressureDecisions.set('macpro', loadDecision('macpro', 0.2));
    const selected = candidate('picked', 'macpro', 'fix/old');
    slots.splice(0, slots.length, selected);
    if (card === 'affinity') {
      const warm = { ...candidate('warm', 'mini', 'fix/old'), lifecycle: 'busy' as const };
      slots.push(warm);
      nudgeCandidates = [
        {
          slot: warm,
          uncommittedCount: 0,
          uncommittedFiles: [],
          nudgeCount: 0,
          ctxPct: null,
          prMatchKind: 'branch-slug',
          riskFlags: [],
          canNudge: false,
        },
      ];
    } else {
      defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
    }
    pickedSlot = expectedSlot = selected.slot;
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectionMethod, 'human-override');
    assert.equal(result.outputs?.selectedSlot, selected.slot);
    await assertPickedSlotReplays(selected.slot);
  });
}

test('the stale-slot picker offers only eligible slots and waits for a human pick', async () => {
  reset('dev', 'TAT-9000');
  for (const slot of slots)
    reuseOutcomes.set(slot.slot, { kind: 'local-work', reason: 'dirty files' });
  defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
  expectedTarget = undefined;
  const selectable = candidate('selectable', 'macpro', 'fix/old');
  slots.splice(
    0,
    slots.length,
    selectable,
    { ...candidate('manual', 'macpro', 'HEAD'), lifecycle: 'manual' },
    { ...candidate('held', 'macpro', 'fix/held'), lifecycle: 'held' },
    { ...candidate('busy', 'macpro', 'fix/busy'), lifecycle: 'busy', agent: 'working' },
    { ...candidate('disabled', 'macpro', 'fix/disabled'), enabled: false },
    { ...candidate('ghost', 'macpro', 'fix/ghost'), missingFromPool: true },
    { ...candidate('repo-blocked', 'macpro', 'fix/blocked'), repoBlocker: 'operator root' },
    candidate('releasing', 'macpro', 'fix/releasing'),
    candidate('handoff', 'macpro', 'fix/handoff'),
    candidate('live-manual', 'macpro', 'fix/live-manual'),
    candidate('owned', 'macpro', 'fix/owned'),
  );
  liveRows.set('releasing', { phase: 'releasing' });
  liveRows.set('handoff', { handoff_run_id: 'other' });
  liveRows.set('live-manual', { lifecycle: 'manual' });
  liveRows.set('owned', { current_run_id: 'active-owner' });
  cancelledHolder = makeRun({ id: 'active-owner', slotId: 'owned', status: 'reviewing' });
  pressureDecisions.set('macpro', loadDecision('macpro', 0.2));
  expectedSlot = pickedSlot = selectable.slot;
  await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(pickerPayload?.kind, 'slot_picker');
  if (pickerPayload?.kind !== 'slot_picker') throw new Error('Missing slot picker');
  assert.equal(pickerPayload.reason, 'all_stale');
  assert.deepEqual(
    pickerPayload.candidates.map((slot) => slot.slotId),
    [selectable.slot],
  );
  assert.equal(selectable.branch, 'fix/old', 'selection does not auto-reset the stale branch');
});

test('the stale-slot picker still permits an explicit node-load override', async () => {
  reset('dev', 'TAT-9000');
  for (const slot of slots)
    reuseOutcomes.set(slot.slot, { kind: 'local-work', reason: 'dirty files' });
  defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
  expectedTarget = undefined;
  const cold = candidate('cold', 'mini', 'fix/cold');
  const hot = candidate('hot', 'macpro', 'fix/hot');
  slots.splice(0, slots.length, cold, hot);
  pressureDecisions.set('mini', loadDecision('mini', 0.2));
  pressureDecisions.set('macpro', loadDecision('macpro', 0.95));
  expectedSlot = pickedSlot = hot.slot;
  await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(pickerPayload?.kind, 'slot_picker');
  if (pickerPayload?.kind !== 'slot_picker') throw new Error('Missing slot picker');
  assert.deepEqual(
    pickerPayload.candidates.map((slot) => slot.slotId),
    [cold.slot, hot.slot],
  );
  assert.equal(hot.branch, 'fix/hot');
});

test('the picker offers a ready phone that on-request keeps from automatic selection', async () => {
  reset('dev', 'TAT-9004');
  expectedTarget = undefined;
  slotSelection = { physicalDevices: 'on-request' };
  const sim: SlotStatus = {
    ...candidate('sim', 'macwork', 'main'),
    lifecycle: 'busy',
    agent: 'working',
  };
  const phone: SlotStatus = {
    ...candidate('macpro-mm-pixel6', 'macpro', 'main'),
    platform: 'android',
    health: { ssh: 'OK', device: 'emu:OK', devserver: 'OK', cdp: 'OFF', fixtures: '4/8' },
    resources: { 'android-device': { adb_serial: '29071JEGR20638' } },
  };
  slots.splice(0, slots.length, sim, phone);
  pressureDecisions.set('macpro', loadDecision('macpro', 0.2));
  expectedSlot = pickedSlot = phone.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  if (pickerPayload?.kind !== 'slot_picker') throw new Error('Missing slot picker');
  assert.deepEqual(
    pickerPayload.candidates.map((s) => s.slotId),
    [phone.slot],
  );
  assert.equal(result.outputs?.selectedSlot, phone.slot);
  assert.equal(result.outputs?.selectionMethod, 'human-override');
  assert.deepEqual(claims, [phone.slot]);
});

test('the picker keeps released legacy rows without a phase eligible', async () => {
  reset('dev', 'TAT-9000');
  for (const slot of slots)
    reuseOutcomes.set(slot.slot, { kind: 'local-work', reason: 'dirty files' });
  defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
  expectedTarget = undefined;
  const legacy = candidate('legacy', 'macpro', 'fix/legacy');
  slots.splice(0, slots.length, legacy);
  liveRows.set(legacy.slot, { lifecycle: 'released', phase: undefined });
  pressureDecisions.set('macpro', loadDecision('macpro', 0.2));
  expectedSlot = pickedSlot = legacy.slot;
  await executeFindSlotStep(run.id, run, 0, context);
  if (pickerPayload?.kind !== 'slot_picker') throw new Error('Missing slot picker');
  assert.deepEqual(
    pickerPayload.candidates.map((s) => s.slotId),
    [legacy.slot],
  );
});

for (const reason of ['no_free_slots', 'missing_required_resources'] as const) {
  test(`the empty ${reason} picker gives an actionable message`, async () => {
    reset('dev', 'TAT-9000');
    expectedTarget = undefined;
    const slot = candidate('waiting', 'macpro', 'fix/old');
    if (reason === 'no_free_slots') slot.lifecycle = 'manual';
    else run.prepareProfile = 'companion-full';
    slots.splice(0, slots.length, slot);
    await assert.rejects(
      executeFindSlotStep(run.id, run, 0, {
        ...context,
        createEngineDecision: async (_id, _reason, description, _actions, payload) => {
          assert.equal(payload?.kind, 'slot_picker');
          if (payload?.kind !== 'slot_picker') throw new Error('Missing slot picker');
          assert.equal(payload.reason, reason);
          assert.deepEqual(payload.candidates, []);
          assert.match(description, /Selection resumes automatically/);
          assert.doesNotMatch(description, /listed/);
          assert.deepEqual(claims, []);
          assert.deepEqual(finishedReclaims, []);
          return 'abort';
        },
      }),
      /Aborted: no suitable slot/,
    );
  });
}

for (const kind of ['local-work', 'unavailable'] as const) {
  test(`automatic selection passes a ${kind} candidate and records its reason`, async () => {
    reset('dev', 'PROOF-9000');
    expectedTarget = undefined;
    const blocked = candidate('blocked', 'first', 'fix/published');
    const safe = candidate('safe', 'second', 'fix/merged');
    slots.splice(0, slots.length, blocked, safe);
    reuseOutcomes.set(blocked.slot, { kind, reason: 'candidate-specific refusal' });
    expectedSlot = safe.slot;
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, safe.slot);
    assert.deepEqual(reuseCalls, ['blocked', 'safe']);
    assert.deepEqual(result.inputs?.reclaimFailures, { blocked: 'candidate-specific refusal' });
    assert.equal(pickerPayload, undefined);
    assert.equal(run.allowedSlots, undefined);
  });
}

test('a candidate a recovery takes after the guard filter is selected again, not a failure', async (t) => {
  reset('dev', 'PROOF-9002');
  expectedTarget = undefined;
  const only = candidate('only', 'first', 'fix/merged');
  slots.splice(0, slots.length, only);
  t.after(() => activePrepareSlots.delete(only.slot));
  let first = true;
  afterReuse = (slotId) => {
    if (!first) return;
    first = false;
    activePrepareSlots.add(slotId);
    reuseOutcomes.set(slotId, { kind: 'unavailable', reason: 'Slot is preparing or refreshing' });
  };
  afterLoadWait = () => {
    activePrepareSlots.delete(only.slot);
    reuseOutcomes.delete(only.slot);
  };
  expectedSlot = only.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, only.slot);
  assert.deepEqual(reuseCalls, [only.slot, only.slot]);
});

test('a candidate whose own recovery failed is passed with its reason, and the next one tried', async () => {
  reset('dev', 'PROOF-9003');
  expectedTarget = undefined;
  const failing = candidate('failing', 'first', 'fix/merged');
  const safe = candidate('safe', 'second', 'fix/merged');
  slots.splice(0, slots.length, failing, safe);
  reuseOutcomes.set(failing.slot, {
    kind: 'unavailable',
    reason: 'Recovery verify: fixtures failed',
  });
  afterReuse = (slotId) => {
    if (slotId === failing.slot)
      liveRows.set(slotId, {
        lifecycle: 'held',
        phase: 'occupied',
        held_reason: 'Recovery verify: fixtures failed',
        workspace_recovery: { id: 'own-failed-recovery' },
        head_sha: 'f'.repeat(40),
      });
  };
  expectedSlot = safe.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, safe.slot);
  assert.deepEqual(reuseCalls, [failing.slot, safe.slot]);
  assert.deepEqual(result.inputs?.reclaimFailures, { failing: 'Recovery verify: fixtures failed' });
});

test('a sole candidate whose own recovery failed fails the run with that reason', async () => {
  reset('dev', 'PROOF-9004');
  expectedTarget = undefined;
  const only = candidate('only', 'first', 'fix/merged');
  slots.splice(0, slots.length, only);
  reuseOutcomes.set(only.slot, { kind: 'unavailable', reason: 'Recovery verify: fixtures failed' });
  afterReuse = (slotId) =>
    liveRows.set(slotId, {
      lifecycle: 'held',
      phase: 'occupied',
      held_reason: 'Recovery verify: fixtures failed',
      workspace_recovery: { id: 'own-failed-recovery' },
      head_sha: 'f'.repeat(40),
    });
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, context),
    /No safely reusable slot: only: Recovery verify: fixtures failed/,
  );
  assert.deepEqual(reuseCalls, [only.slot]);
});

test('a clean main checkout is selected regardless of numeric stale score', async () => {
  reset('dev', 'PROOF-9001');
  expectedTarget = undefined;
  const safe = candidate('safe-main', 'first', 'main');
  safe.hostLoad = { cpuPercent: 95, memoryPercent: 90, diskPercent: 50, headroom: 'red' };
  slots.splice(0, slots.length, safe);
  assert.ok(scoring.slotScore(safe) >= 50, 'exercise the numeric stale-score threshold');
  expectedSlot = 'safe-main';
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, expectedSlot);
  assert.deepEqual(reuseCalls, [expectedSlot]);
  assert.equal(pickerPayload, undefined);
});

test(
  'find-slot takes an idle ready slot in under 10 s while a better-ranked dirty one waits for recovery',
  {
    timeout: 10_000,
  },
  async () => {
    reset('dev', 'PROOF-9004');
    expectedTarget = undefined;
    const dirty = candidate('dirty', 'first', 'fix/published');
    const ready = candidate('ready', 'second', 'main');
    ready.hostLoad = { cpuPercent: 95, memoryPercent: 90, diskPercent: 50, headroom: 'red' };
    slots.splice(0, slots.length, dirty, ready);
    assert.equal(
      scoring.findBestSlot(slots, project)?.slot,
      dirty.slot,
      'the dirty slot ranks first',
    );
    cleanSlots.add(ready.slot);
    // F322: a recovery that never ends, as a slow fetch did, must not hold dispatch.
    recoveryGate = new Promise(() => {});
    expectedSlot = ready.slot;
    const started = Date.now();
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.ok(Date.now() - started < 10_000);
    assert.equal(result.outputs?.selectedSlot, ready.slot);
    assert.deepEqual(reuseCalls, [], 'no candidate is recovered inline');
    assert.deepEqual(claims, [ready.slot]);
  },
);

test('unknown evidence with no safe candidate refuses with reasons without a picker', async () => {
  reset('dev', 'PROOF-9002');
  slots.splice(0, slots.length, candidate('unreachable', 'first', 'main'));
  reuseOutcomes.set('unreachable', { kind: 'unavailable', reason: 'Git transport unavailable' });
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, context),
    /No safely reusable slot: unreachable: Git transport unavailable/,
  );
  assert.equal(pickerPayload, undefined);
  assert.deepEqual(claims, []);
});

test('an explicit wizard fresh dispatch records the CPU-idle bypass warning before returning', async () => {
  reset('dev', 'TAT-9003');
  expectedTarget = undefined;
  const selected = slots[0]!;
  selected.branch = 'main';
  run.slotId = selected.slot;
  run.allowedSlots = [selected.slot];
  run.engineState!.flags = { freshReuse: true };
  pressureDecisions.set(selected.machine, loadDecision(selected.machine, 0.95));
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.via, 'wizard-fresh-reuse');
  assert.equal(result.outputs?.selectionMethod, 'human-override');
  assert.match(
    String(result.outputs?.selectionReason),
    /Warning:.*CPU idle 5\.00%.*explicitly pinned slot/,
  );
  assert.match(JSON.stringify(result.inputs?.hostLoadSelection), /"skipped":false/);
  assert.deepEqual(freshTeardowns, [selected.slot]);
  assert.deepEqual(loadWaits, []);
});

const rival = (): Run =>
  makeRun({
    id: 'rival-dispatch',
    project,
    status: 'writing-task',
    engineState: { generation: 0 },
  });

for (const clean of [true, false]) {
  test(`automatic ${clean ? 'clean' : 'recovered'} candidate claimed during preview queues and reselects`, async () => {
    reset('dev', 'TAT-9000');
    expectedTarget = undefined;
    const first = slots[0]!;
    const alternate = slots[1]!;
    first.branch = alternate.branch = 'main';
    run.allowedSlots = [first.slot, alternate.slot];
    if (clean) {
      cleanSlots.add(first.slot);
      cleanSlots.add(alternate.slot);
    }
    freshPreview = true;
    const holder = rival();
    holder.slotId = first.slot;
    beforePreview = () => {
      beforePreview = undefined;
      first.phase = 'preparing';
      applyRivalClaim(first.slot, holder);
    };
    afterLoadWait = () => {
      assert.equal(loadWaits.length, 1);
      assert.match(String(run.steps[0]!.inputs?.slotClaimWaitReason), /Lost slot macpro-mmt-1/);
      assert.ok(run.steps[0]!.queuedSince, 'the retry counts as queue time');
      assert.deepEqual(claims, []);
      expectedSlot = alternate.slot;
    };
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, alternate.slot);
    assert.equal(run.requestedSlotId, null, 'an automatic candidate never becomes a pin');
    assert.deepEqual(run.allowedSlots, [first.slot, alternate.slot]);
    assert.deepEqual(claims, [alternate.slot]);
    assert.deepEqual(loadWaits, [1_000]);
    assert.equal(liveRows.get(first.slot)?.current_run_id, holder.id);
    assert.deepEqual(reclaims, [], 'the live rival is never reclaimed');
  });
}

test('a claim another dispatch won selects again instead of failing the run', async () => {
  reset('fix-bug', 'TAT-4137');
  run.allowedSlots = ['macpro-mmt-1', 'macpro-mmt-2'];
  rivalClaim = { slot: 'macpro-mmt-1', rival: rival() };
  afterLoadWait = () => {
    assert.match(
      String(run.steps[0]!.inputs?.slotClaimWaitReason),
      /Lost slot macpro-mmt-1: slot is claimed by live run rival-dispatch \(writing-task\)/,
    );
    assert.equal(run.slotId, null, 'the lost claim no longer binds the run');
    assert.equal(run.pressureAdmissionRef, undefined, 'the new pick is admitted afresh');
    // The branch-matching slot is gone, so selection falls back to a scored pick.
    expectedSlot = 'macpro-mmt-2';
    expectedTarget = undefined;
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-2');
  assert.deepEqual(claims, ['macpro-mmt-2']);
  assert.deepEqual(loadWaits, [1_000]);
});

test('a pinned run whose slot another dispatch won waits through its teardown, then claims it', async () => {
  reset('fix-bug', 'TAT-4137');
  run.allowedSlots = ['macpro-mmt-1'];
  const holder = rival();
  rivalClaim = { slot: 'macpro-mmt-1', rival: holder };
  let polls = 0;
  afterLoadWait = () => {
    assert.match(
      String(run.steps[0]!.inputs?.slotClaimWaitReason),
      /Waiting for slot macpro-mmt-1: slot is claimed by live run rival-dispatch/,
    );
    assert.ok(run.steps[0]!.queuedSince, 'the wait is queue time');
    assert.deepEqual(claims, []);
    polls += 1;
    // The winner ends with its slot still busy, then the slot releases, then it is ready.
    if (polls === 1) holder.status = 'done';
    if (polls === 2)
      liveRows.set('macpro-mmt-1', { ...liveRows.get('macpro-mmt-1'), phase: 'releasing' });
    if (polls === 3) {
      liveRows.set('macpro-mmt-1', { current_run_id: null, lifecycle: 'ready', phase: null });
      Object.assign(slots[0]!, { lifecycle: 'ready', currentRunId: null });
    }
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
  assert.deepEqual(claims, ['macpro-mmt-1']);
  // The release itself is waited out by the explicit pick's own bounded poll.
  assert.deepEqual(loadWaits, [5_000, 5_000, 2_000]);
  assert.equal(run.steps[0]!.queuedSince, undefined);
});

test('a queued run that loses the queue pick reselects under automatic load policy', async () => {
  reset('fix-bug', 'TAT-4137');
  // The queue wrote its own pick into the run; the item's scope is the allowlist.
  Object.assign(run, {
    slotId: 'macpro-mmt-1',
    queuedAt: new Date().toISOString(),
    allowedSlots: ['macpro-mmt-1', 'macpro-mmt-2'],
  });
  rivalClaim = { slot: 'macpro-mmt-1', rival: rival() };
  afterLoadWait = () => {
    assert.match(String(run.steps[0]!.inputs?.slotClaimWaitReason), /Lost slot macpro-mmt-1/);
    assert.equal(run.slotId, null);
    expectedSlot = 'macpro-mmt-2';
    expectedTarget = undefined;
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-2');
  assert.deepEqual(previewPins.slice(-1), [false], 'the fresh pick is not relaxed like a pin');
});

test('a direct pick inside a filtered allowlist waits for that slot', async () => {
  reset('fix-bug', 'TAT-4137');
  // The wizard sends the operator's slot plus every slot its machine filter shows.
  Object.assign(run, { slotId: 'macpro-mmt-1', allowedSlots: ['macpro-mmt-1', 'macpro-mmt-2'] });
  const holder = rival();
  rivalClaim = { slot: 'macpro-mmt-1', rival: holder };
  afterLoadWait = () => {
    assert.match(
      String(run.steps[0]!.inputs?.slotClaimWaitReason),
      /Waiting for slot macpro-mmt-1/,
    );
    assert.equal(run.slotId, 'macpro-mmt-1');
    holder.status = 'done';
    liveRows.set('macpro-mmt-1', { current_run_id: null, lifecycle: 'ready', phase: null });
    Object.assign(slots[0]!, { lifecycle: 'ready', currentRunId: null });
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
  assert.deepEqual(previewPins, [true, true]);
});

test('an operator pick from an earlier find-slot does not pin a later lost claim', async () => {
  reset('fix-bug', 'TAT-4137');
  run.allowedSlots = ['macpro-mmt-1', 'macpro-mmt-2'];
  run.steps[0]!.startedAt = new Date().toISOString();
  run.decisions.push({
    id: 'earlier-pick',
    type: 'engine_no_suitable_slot',
    title: 'Pick a slot',
    description: '',
    actions: [{ id: 'pick', label: 'Pick', style: 'primary' }],
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    resolvedAt: new Date(Date.now() - 3_500_000).toISOString(),
    resolvedAction: 'pick',
    selectionData: { slotId: 'macpro-mmt-1' },
  });
  rivalClaim = { slot: 'macpro-mmt-1', rival: rival() };
  afterLoadWait = () => {
    assert.match(String(run.steps[0]!.inputs?.slotClaimWaitReason), /Lost slot macpro-mmt-1/);
    expectedSlot = 'macpro-mmt-2';
    expectedTarget = undefined;
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-2');
  assert.deepEqual(loadWaits, [1_000]);
});

test('a pinned run cancelled while it waits for its slot stops without claiming', async () => {
  reset('fix-bug', 'TAT-4137');
  run.allowedSlots = ['macpro-mmt-1'];
  rivalClaim = { slot: 'macpro-mmt-1', rival: rival() };
  afterLoadWait = () => {
    run.status = 'cancelled';
  };
  await assert.rejects(executeFindSlotStep(run.id, run, 0, context), /changed while waiting/);
  assert.deepEqual(claims, []);
});

test('a lost operator pick waits for that slot like a pin', async () => {
  reset('fix-bug', 'TAT-4137');
  run.allowedSlots = ['macpro-mmt-1', 'macpro-mmt-2'];
  run.decisions.push({
    id: 'operator-pick',
    type: 'engine_no_suitable_slot',
    title: 'Pick a slot',
    description: '',
    actions: [{ id: 'pick', label: 'Pick', style: 'primary' }],
    createdAt: new Date().toISOString(),
    resolvedAt: new Date().toISOString(),
    resolvedAction: 'pick',
    selectionData: { slotId: 'macpro-mmt-1' },
  });
  const holder = rival();
  rivalClaim = { slot: 'macpro-mmt-1', rival: holder };
  afterLoadWait = () => {
    assert.match(
      String(run.steps[0]!.inputs?.slotClaimWaitReason),
      /Waiting for slot macpro-mmt-1/,
    );
    assert.equal(run.slotId, 'macpro-mmt-1', 'the pick stays the slot to claim');
    holder.status = 'done';
    liveRows.set('macpro-mmt-1', { current_run_id: null, lifecycle: 'ready', phase: null });
    Object.assign(slots[0]!, { lifecycle: 'ready', currentRunId: null });
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
  assert.deepEqual(claims, ['macpro-mmt-1']);
  assert.deepEqual(previewPins.slice(-1), [true], 'the pick is claimed under its pin policy');
});

/** glm-5p3 is listed on node-a only; node-b lists other models, so it is known to lack it. */
function piOnNodeA(): void {
  nodeModelCatalogs.record('pi', 'node-a', ['litellm/glm-5p3', 'xai/grok-4.7']);
  nodeModelCatalogs.record('pi', 'node-b', ['xai/grok-4.7']);
  run.metrics = { ...run.metrics, runner: 'pi', model: 'litellm/glm-5p3' };
}

test('branch affinity never claims a held slot whose node lacks the run model', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  piOnNodeA();
  affinitySlot = { ...candidate('held-b', 'node-b', branch), lifecycle: 'held' };
  const free = candidate('free-a', 'node-a', 'main');
  slots.splice(0, slots.length, affinitySlot, free);
  cleanSlots.add(free.slot);
  expectedSlot = free.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, free.slot);
  assert.notEqual(result.outputs?.selectionMethod, 'affinity');
  assert.deepEqual(claims, [free.slot]);
});

test('branch affinity skips a held slot still under a prepare guard', async (t) => {
  reset('pr-complete', 'example-org/terminal#210');
  affinitySlot = { ...candidate('held-guarded', 'node-a', branch), lifecycle: 'held' };
  const free = candidate('free-a', 'node-a', 'main');
  slots.splice(0, slots.length, affinitySlot, free);
  cleanSlots.add(free.slot);
  expectedSlot = free.slot;
  activePrepareSlots.add(affinitySlot.slot);
  t.after(() => activePrepareSlots.delete('held-guarded'));
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, free.slot);
  assert.notEqual(result.outputs?.selectionMethod, 'affinity');
  assert.deepEqual(claims, [free.slot]);
});

test('a held affinity slot that refuses its claim falls back to another eligible slot', async (t) => {
  reset('pr-complete', 'example-org/terminal#210');
  affinitySlot = { ...candidate('held-recovery', 'node-a', branch), lifecycle: 'held' };
  const free = candidate('free-b', 'node-b', 'main');
  slots.splice(0, slots.length, affinitySlot, free);
  // The preview admitted the affinity machine; the fallback lands on another one.
  pressureRefs = true;
  run.pressureAdmissionRef = { machine: 'node-a', pressureGeneration: 'current' };
  cleanSlots.add(free.slot);
  expectedSlot = free.slot;
  liveRows.set(affinitySlot.slot, {
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    held_reason: 'Recovery cleanup: checkout could not be parked',
    workspace_recovery: { id: 'failed-recovery' },
  });
  heldClaims.add(affinitySlot.slot);
  t.after(() => heldClaims.clear());
  for (const [machine, cpu] of [
    ['node-a', 0.2],
    ['node-b', 0.6],
  ] as const)
    // Evaluated and green: an enforced decision, unlike `loadDecision`'s disabled gate.
    pressureDecisions.set(machine, {
      outcome: 'admitted',
      machine,
      state: 'green',
      evidence: loadDecision(machine, cpu).evidence,
    });
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, free.slot);
  assert.equal(run.pressureAdmissionRef, undefined, 'the fallback pick is admitted afresh');
  assert.notEqual(result.outputs?.selectionMethod, 'affinity');
  assert.deepEqual(claims, [free.slot]);
  assert.match(
    String((result.inputs?.affinityRefusal as { reason?: string } | undefined)?.reason),
    /resume its recovery with `farmslot slot refresh held-recovery --recover`/,
  );
});

test("an affinity slot whose previous run's recovery is held falls back before the claim", async () => {
  reset('pr-complete', 'example-org/terminal#210');
  affinitySlot = { ...candidate('held-journal', 'node-a', branch), lifecycle: 'held' };
  const free = candidate('free-b', 'node-b', 'main');
  slots.splice(0, slots.length, affinitySlot, free);
  cleanSlots.add(free.slot);
  expectedSlot = free.slot;
  // The previous run's recovery journal holds the checkout; its cleanup refuses as a plain error.
  liveRows.set(affinitySlot.slot, {
    workspace_recovery: {
      id: 'previous-recovery',
      phase: 'cleanup',
      completed: ['inspect'],
      identity: {
        epoch: 3,
        branch,
        headSha: 'a'.repeat(40),
        dirtyFingerprint: '',
        currentRunId: null,
        cleanupRunId: null,
        handoffRunId: null,
        recoveryId: 'previous-recovery',
      },
    },
  });
  finishedRefusal = 'Finished slot held-journal cleanup refused: recovery is held';
  finishedRefusalOnce = true;
  pressureRefs = true;
  run.pressureAdmissionRef = { machine: 'node-a', pressureGeneration: 'current' };
  for (const [machine, cpu] of [
    ['node-a', 0.2],
    ['node-b', 0.6],
  ] as const)
    pressureDecisions.set(machine, {
      outcome: 'admitted',
      machine,
      state: 'green',
      evidence: loadDecision(machine, cpu).evidence,
    });
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(finishedReclaims, [affinitySlot.slot, free.slot]);
  assert.equal(result.outputs?.selectedSlot, free.slot);
  assert.deepEqual(claims, [free.slot]);
  assert.match(
    String((result.inputs?.affinityRefusal as { reason?: string } | undefined)?.reason),
    /cleanup refused: recovery is held/,
  );
});

test('the branch-affinity card does not offer a free slot still under a prepare guard', async (t) => {
  reset('pr-complete', 'example-org/terminal#210');
  const busy: SlotStatus = {
    ...candidate('busy-a', 'node-a', branch),
    lifecycle: 'busy',
    agent: 'working',
  };
  const guarded = candidate('free-guarded', 'node-a', 'main');
  const free = candidate('free-a', 'node-a', 'main');
  slots.splice(0, slots.length, busy, guarded, free);
  activePrepareSlots.add(guarded.slot);
  t.after(() => activePrepareSlots.delete('free-guarded'));
  nudgeCandidates = [
    {
      slot: busy,
      uncommittedCount: 0,
      uncommittedFiles: [],
      nudgeCount: 0,
      ctxPct: null,
      prMatchKind: 'branch-slug',
      riskFlags: [],
      canNudge: false,
    },
  ];
  const offered: string[] = [];
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, {
      ...context,
      createEngineDecision: async (_id, reason, _description, _actions, payload) => {
        assert.equal(reason, 'branch_affinity_nudge');
        assert.ok(payload?.kind === 'branch_affinity_nudge');
        offered.push(...payload.freeSlotCandidates.map((slot) => slot.slotId));
        return 'abort';
      },
    }),
    /Aborted: branch-affinity nudge declined/,
  );
  assert.deepEqual(offered, [free.slot]);
});

test('an automatic pick skips a free slot still under a prepare guard', async (t) => {
  reset('dev', 'PROOF-9001');
  expectedTarget = undefined;
  const guarded = candidate('guarded-main', 'first', 'main');
  const free = candidate('free-main', 'first', 'main');
  slots.splice(0, slots.length, guarded, free);
  activePrepareSlots.add(guarded.slot);
  t.after(() => activePrepareSlots.delete('guarded-main'));
  expectedSlot = free.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, free.slot);
  assert.ok(!reuseCalls.includes(guarded.slot), 'the guarded slot is never considered');
});

test('a skip-prepare pick passes a guarded slot that ranks first, without a lost claim', async (t) => {
  reset('dev', 'PROOF-9001');
  expectedTarget = undefined;
  run.engineState = { generation: 0, flags: { skipPrepare: true } };
  const guarded = candidate('guarded-main', 'first', 'main');
  const free = candidate('free-main', 'first', 'main');
  slots.splice(0, slots.length, guarded, free);
  beginTerminalTeardown(guarded.slot);
  t.after(() => endTerminalTeardown('guarded-main'));
  expectedSlot = free.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, free.slot);
  assert.deepEqual(loadWaits, [], 'no claim was lost on the way');
});

test(
  'a teardown that ends before the picker listens still retries selection',
  { timeout: 5_000 },
  async (t) => {
    reset('dev', 'PROOF-9001');
    expectedTarget = undefined;
    const only = candidate('guarded-main', 'first', 'main');
    slots.splice(0, slots.length, only);
    expectedSlot = only.slot;
    beginTerminalTeardown(only.slot);
    let ended = false;
    const end = () => {
      if (!ended) endTerminalTeardown('guarded-main');
      ended = true;
    };
    t.after(end);
    // The picker reads each free slot's row after selection skipped the slot.
    const readRow = liveRows.get.bind(liveRows);
    t.mock.method(liveRows, 'get', (slotId: string) => {
      end();
      return readRow(slotId);
    });
    let cards = 0;
    const result = await executeFindSlotStep(run.id, run, 0, {
      ...context,
      createEngineDecision: (...args) => {
        cards++;
        return createEngineDecision(...args);
      },
    });
    assert.equal(cards, 1, 'the slot was still guarded when selection read it');
    assert.equal(result.outputs?.selectedSlot, only.slot);
  },
);

test('a slot guarded while its claim is admitted is refused as a conflict and another is picked', async (t) => {
  reset('dev', 'PROOF-9001');
  expectedTarget = undefined;
  const first = candidate('first-main', 'first', 'main');
  const second = candidate('second-main', 'first', 'main');
  slots.splice(0, slots.length, first, second);
  t.after(() => activePrepareSlots.delete('first-main'));
  expectedSlot = first.slot;
  duringClaimAdmission = (slotId) => {
    assert.equal(slotId, first.slot);
    duringClaimAdmission = undefined;
    // Upkeep takes the guard on the slot this claim is about to take.
    activePrepareSlots.add(first.slot);
    expectedSlot = second.slot;
  };
  // A lost claim selects again after a short pause.
  afterLoadWait = () => {};
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.deepEqual(loadWaits, [1_000]);
  assert.deepEqual(claims, [second.slot]);
  assert.equal(result.outputs?.selectedSlot, second.slot);
});

test('the slot picker does not offer a slot still under a prepare guard', async (t) => {
  reset('dev', 'TAT-9000');
  defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
  expectedTarget = undefined;
  const selectable = candidate('selectable', 'macpro', 'fix/old');
  const guarded = candidate('guarded', 'macpro', 'fix/guarded');
  slots.splice(0, slots.length, selectable, guarded);
  activePrepareSlots.add(guarded.slot);
  t.after(() => activePrepareSlots.delete('guarded'));
  pressureDecisions.set('macpro', loadDecision('macpro', 0.2));
  expectedSlot = pickedSlot = selectable.slot;
  await executeFindSlotStep(run.id, run, 0, context);
  if (pickerPayload?.kind !== 'slot_picker') throw new Error('Missing slot picker');
  assert.deepEqual(
    pickerPayload.candidates.map((slot) => slot.slotId),
    [selectable.slot],
  );
});

test('a picked slot guarded after the card was shown is claimed only once the guard clears', async (t) => {
  reset('dev', 'TAT-9000');
  defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
  expectedTarget = undefined;
  const selectable = candidate('selectable', 'macpro', 'fix/old');
  slots.splice(0, slots.length, selectable);
  pressureDecisions.set('macpro', loadDecision('macpro', 0.2));
  expectedSlot = pickedSlot = selectable.slot;
  t.after(() => activePrepareSlots.delete('selectable'));
  afterLoadWait = () => {
    assert.deepEqual(claims, [], 'no claim while the guard holds');
    activePrepareSlots.delete(selectable.slot);
  };
  await executeFindSlotStep(run.id, run, 0, {
    ...context,
    createEngineDecision: async (...args) => {
      const action = await context.createEngineDecision(...args);
      // Upkeep takes the guard between the card and the pick.
      if (args[1] === 'no_suitable_slot') activePrepareSlots.add(selectable.slot);
      return action;
    },
  });
  assert.equal(loadWaits.length, 1, 'one wait for the guard');
  assert.deepEqual(claims, [selectable.slot]);
});

test('a pinned fresh reuse on a node that lacks the run model is refused before teardown', async () => {
  reset('dev', 'deeeed/farmslot#1776');
  expectedTarget = undefined;
  piOnNodeA();
  const pinned = candidate('pinned-b', 'node-b', 'main');
  slots.splice(0, slots.length, pinned, candidate('free-a', 'node-a', 'main'));
  run.slotId = pinned.slot;
  run.allowedSlots = [pinned.slot];
  run.engineState!.flags = { freshReuse: true };
  await assert.rejects(executeFindSlotStep(run.id, run, 0, context), {
    message:
      'Fresh-reuse no longer valid: pi model litellm/glm-5p3 is not listed on node-b; only on node-a. Pick a slot again.',
  });
  assert.deepEqual(freshTeardowns, []);
  assert.deepEqual(claims, []);
});

test('the clean-slot pick skips a better-ranked slot whose node lacks the run model', async () => {
  reset('dev', 'deeeed/farmslot#1776');
  expectedTarget = undefined;
  piOnNodeA();
  const lacking = candidate('clean-b', 'node-b', 'main');
  const listing = candidate('clean-a', 'node-a', 'main');
  listing.hostLoad = { cpuPercent: 95, memoryPercent: 90, diskPercent: 50, headroom: 'red' };
  slots.splice(0, slots.length, lacking, listing);
  assert.equal(scoring.findBestSlot(slots, project)?.slot, lacking.slot, 'node-b ranks first');
  cleanSlots.add(lacking.slot);
  cleanSlots.add(listing.slot);
  expectedSlot = listing.slot;
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, listing.slot);
  assert.deepEqual(reuseCalls, []);
  assert.deepEqual(claims, [listing.slot]);
});

for (const placement of ['clean', 'affinity'] as const) {
  test(`a stale model listing steers ${placement} find-slot placement`, async (t) => {
    reset(placement === 'affinity' ? 'pr-complete' : 'dev', 'example-org/terminal#210');
    expectedTarget = placement === 'affinity' ? branch : undefined;
    let now = 0;
    const clock = mock.method(Date, 'now', () => now);
    t.after(() => clock.mock.restore());
    const lacking = candidate('stale-b', 'stale-node-b', branch);
    const listing = candidate('stale-a', 'stale-node-a', 'main');
    pressureDecisions.set(lacking.machine, loadDecision(lacking.machine, 0.2));
    pressureDecisions.set(listing.machine, loadDecision(listing.machine, 0.2));
    if (placement === 'affinity') {
      lacking.lifecycle = 'held';
      affinitySlot = lacking;
    } else lacking.health.cdp = 'Wallet';
    slots.splice(0, slots.length, lacking, listing);
    nodeModelCatalogs.record('pi', lacking.machine, ['xai/grok-4.7']);
    nodeModelCatalogs.record('pi', listing.machine, ['litellm/kimi-k3']);
    run.metrics = { ...run.metrics, runner: 'pi', model: 'litellm/kimi-k3' };
    now = 5 * 60_000;
    cleanSlots.add(lacking.slot);
    cleanSlots.add(listing.slot);
    expectedSlot = listing.slot;
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, listing.slot);
    assert.deepEqual(claims, [listing.slot]);
  });
}

// F306: a slot's task binding and runtime follow its pool app, never run.app.
type DecideOptions = Parameters<(typeof context)['createEngineDecision']>[5];
interface AppBindingAsk {
  payload: AppBindingMismatchPayload;
  description: string;
  options: DecideOptions;
  /** What had happened to slots when the card opened. */
  claims: string[];
  reuseCalls: string[];
  freshTeardowns: string[];
  finishedReclaims: string[];
}
function poolOf(machine: string, entries: Array<[string, string, boolean]>): PoolConfig {
  return {
    machine,
    project,
    platform: 'ios',
    os: 'test',
    host: machine,
    sshUser: 'fixture',
    slots: entries.map(([id, app, enabled]) => ({
      id,
      enabled,
      mode: 'dispatch' as const,
      project,
      repo: `/repos/${id}`,
      session: id,
      app,
    })),
  };
}
function bindAudiolabApps(): void {
  for (const [id, app] of [
    ['macpro-mmt-1', 'apps/playground'],
    ['macpro-mmt-2', 'apps/sherpa-voice'],
    ['macwork-mmt-1', 'apps/playground'],
    ['mini-mmt-1', 'apps/sherpa-voice'],
  ] as const)
    slotApps.set(id, app);
  projectApps = {
    recipe: { app: 'apps/playground' },
    apps: ['apps/playground', 'apps/sherpa-voice'],
  };
  pools = [
    poolOf('macpro', [
      ['macpro-mmt-1', 'apps/playground', true],
      ['macpro-mmt-2', 'apps/sherpa-voice', true],
    ]),
    // The fleet has macwork-mmt-2 disabled: not listed although its pool entry says enabled.
    poolOf('macwork', [
      ['macwork-mmt-1', 'apps/playground', true],
      ['macwork-mmt-2', 'apps/sherpa-voice', true],
    ]),
    // Listed: the fleet's enablement counts, not the raw pool flag.
    poolOf('mini', [['mini-mmt-1', 'apps/sherpa-voice', false]]),
  ];
}
/** Answers the app card with `answer`, any other card from `others`, and records each answer. */
function appBindingContext(
  answer: 'abort' | 'continue',
  asked: AppBindingAsk[],
  others: Record<string, string> = {},
): typeof context {
  return {
    ...context,
    createEngineDecision: async (_id, reason, description, actions, payload, options) => {
      const action = reason === 'app_binding_mismatch' ? answer : others[reason];
      if (!action) throw new Error(`unexpected ${reason} decision`);
      if (reason === 'app_binding_mismatch') {
        assert.ok(payload?.kind === 'app_binding_mismatch');
        asked.push({
          payload,
          description,
          options,
          claims: [...claims],
          reuseCalls: [...reuseCalls],
          freshTeardowns: [...freshTeardowns],
          finishedReclaims: [...finishedReclaims],
        });
      }
      const at = new Date().toISOString();
      run.decisions.push({
        id: `${reason}-${run.decisions.length}`,
        type: `engine_${reason}`,
        title: reason,
        description,
        actions,
        createdAt: at,
        resolvedAt: at,
        resolvedAction: action,
        ...(payload ? { payload } : {}),
      });
      return action;
    },
  };
}
const playgroundSlotMismatch: AppBindingMismatchPayload = {
  kind: 'app_binding_mismatch',
  slotId: 'macpro-mmt-1',
  runApp: 'apps/sherpa-voice',
  slotApp: 'apps/playground',
  source: 'slot',
  boundSlots: ['macpro-mmt-2', 'mini-mmt-1'],
};
const untouched = { claims: [], reuseCalls: [], freshTeardowns: [], finishedReclaims: [] };
const sherpaRunOn = (slotId?: string): void => {
  bindAudiolabApps();
  if (slotId) run.slotId = slotId;
  run.app = 'apps/sherpa-voice';
};
const abortedOnPlayground =
  /App binding mismatch: macpro-mmt-1 is bound to apps\/playground, not apps\/sherpa-voice; aborted before the claim/;

test('a pinned slot bound to another app asks before anything else, and abort leaves it untouched', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn('macpro-mmt-1');
  const asked: AppBindingAsk[] = [];
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, appBindingContext('abort', asked)),
    abortedOnPlayground,
  );
  assert.deepEqual(
    asked.map((ask) => ask.payload),
    [playgroundSlotMismatch],
  );
  assert.match(
    asked[0]!.description,
    /Slots bound to apps\/sherpa-voice: macpro-mmt-2, mini-mmt-1\./,
  );
  assert.deepEqual(
    {
      claims: asked[0]!.claims,
      reuseCalls: asked[0]!.reuseCalls,
      freshTeardowns: asked[0]!.freshTeardowns,
      finishedReclaims: asked[0]!.finishedReclaims,
    },
    untouched,
  );
  assert.deepEqual({ claims, reuseCalls, freshTeardowns, finishedReclaims }, untouched);
  assert.equal(liveRows.has('macpro-mmt-1'), false, 'the slot row is untouched');
  assert.equal(slots[0]!.lifecycle, 'ready');
});

test('continue selects again, then claims on the replayed answer and records the binding', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn('macpro-mmt-1');
  const asked: AppBindingAsk[] = [];
  const result = await executeFindSlotStep(run.id, run, 0, appBindingContext('continue', asked));
  assert.equal(asked.length, 1, 'the restarted attempt replays the answer');
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
  assert.deepEqual(claims, ['macpro-mmt-1']);
  assert.deepEqual(result.outputs?.appBinding, playgroundSlotMismatch);
  // Any stored answer for this slot and these apps replays; another binding asks again.
  const { options } = asked[0]!;
  const recorded = run.decisions.at(-1)!;
  const variant = (patch: Partial<RunDecision>): RunDecision => ({ ...recorded, ...patch });
  assert.equal(options?.canReplay?.(recorded), true);
  assert.equal(options?.canReplay?.(variant({ resolvedAction: 'abort' })), true);
  assert.equal(
    options?.canReplay?.(
      variant({ payload: { ...playgroundSlotMismatch, slotId: 'macpro-mmt-2' } }),
    ),
    false,
  );
  assert.equal(
    options?.canReplay?.(
      variant({ payload: { ...playgroundSlotMismatch, runApp: 'apps/minimal' } }),
    ),
    false,
  );
});

test('an abort resolved with no live waiter fails the resumed find-slot without a new card', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn('macpro-mmt-1');
  // A gateway restart dropped the waiter; the operator's abort was recorded and find-slot resumed.
  const at = new Date().toISOString();
  run.decisions.push({
    id: 'app-binding-before-restart',
    type: 'engine_app_binding_mismatch',
    title: 'App binding mismatch',
    description: '',
    actions: [
      { id: 'abort', label: 'Abort run', style: 'danger' },
      { id: 'continue', label: 'Continue on apps/playground', style: 'secondary' },
    ],
    createdAt: at,
    resolvedAt: at,
    resolvedAction: 'abort',
    payload: playgroundSlotMismatch,
  });
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, {
      ...context,
      createEngineDecision: async (_id, reason) => {
        throw new Error(`unexpected ${reason} decision`);
      },
    }),
    abortedOnPlayground,
  );
  assert.deepEqual(claims, []);
});

test('a run whose app matches the slot binding is never asked', async () => {
  reset('fix-bug', 'TAT-4137');
  bindAudiolabApps();
  run.slotId = 'macpro-mmt-1';
  run.app = './apps/playground/';
  const result = await executeFindSlotStep(run.id, run, 0, appBindingContext('abort', []));
  assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
  assert.deepEqual(claims, ['macpro-mmt-1']);
  assert.equal(result.outputs?.appBinding, undefined);
});

test('a scored pick asks about its app before safe reuse touches the slot', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn();
  const asked: AppBindingAsk[] = [];
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, appBindingContext('abort', asked)),
    abortedOnPlayground,
  );
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.reuseCalls, [], 'the card opens before safe reuse');
  assert.deepEqual({ claims, reuseCalls, freshTeardowns, finishedReclaims }, untouched);
});

test('continue on a scored pick reuses and claims it only after selecting again', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn();
  const asked: AppBindingAsk[] = [];
  const result = await executeFindSlotStep(run.id, run, 0, appBindingContext('continue', asked));
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.reuseCalls, []);
  assert.deepEqual(reuseCalls, ['macpro-mmt-1']);
  assert.deepEqual(claims, ['macpro-mmt-1']);
  assert.deepEqual(result.outputs?.appBinding, playgroundSlotMismatch);
});

test('kill-and-dispatch-fresh asks about the busy slot app before any takeover step', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  sherpaRunOn();
  const warm = slots[2]!;
  warm.lifecycle = 'busy';
  warm.agent = 'working';
  warm.branch = branch;
  nudgeCandidates = [
    {
      slot: warm,
      uncommittedCount: 0,
      uncommittedFiles: [],
      nudgeCount: 0,
      ctxPct: null,
      prMatchKind: 'branch-slug',
      riskFlags: [],
      canNudge: false,
    },
  ];
  const asked: AppBindingAsk[] = [];
  await assert.rejects(
    executeFindSlotStep(
      run.id,
      run,
      0,
      appBindingContext('abort', asked, { branch_affinity_nudge: 'fresh' }),
    ),
    /App binding mismatch: macwork-mmt-1 is bound to apps\/playground, not apps\/sherpa-voice/,
  );
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.freshTeardowns, [], 'nothing is killed while the card is open');
  assert.deepEqual(asked[0]!.claims, []);
  assert.deepEqual({ claims, reuseCalls, freshTeardowns, finishedReclaims }, untouched);
});

for (const [cause, fail] of [
  [
    'the status file cannot be read',
    () => {
      fleetReadFailure = true;
    },
  ],
  [
    'a pool file could not be read',
    () => {
      fleetPoolErrors = [{ file: 'macwork.json', error: 'Unexpected end of JSON input' }];
    },
  ],
] as const) {
  test(`the card says the bound slots could not be listed when ${cause}`, async () => {
    reset('fix-bug', 'TAT-4137');
    sherpaRunOn('macpro-mmt-1');
    fail();
    const asked: AppBindingAsk[] = [];
    await assert.rejects(
      executeFindSlotStep(run.id, run, 0, appBindingContext('abort', asked)),
      abortedOnPlayground,
    );
    assert.match(
      asked[0]!.description,
      /The slots bound to apps\/sherpa-voice could not be listed\./,
    );
    assert.equal(asked[0]!.payload.boundSlots, undefined);
  });
}

const resolvedAt = () => new Date().toISOString();
const appAnswer = (payload: AppBindingMismatchPayload, action: string): RunDecision => ({
  id: `app-binding-${payload.slotId}-${action}`,
  type: 'engine_app_binding_mismatch',
  title: 'App binding mismatch',
  description: '',
  actions: [
    { id: 'abort', label: 'Abort run', style: 'danger' },
    { id: 'continue', label: `Continue on ${payload.slotApp}`, style: 'secondary' },
  ],
  createdAt: resolvedAt(),
  resolvedAt: resolvedAt(),
  resolvedAction: action,
  payload,
});

test('continue after a picker pick claims that pick even when another slot frees up', async () => {
  reset('dev', 'TAT-9100');
  run.requestedSlotId = null;
  expectedTarget = undefined;
  // `cold` is the automatic choice but has local work; `hot` is only pickable by hand.
  const cold = candidate('cold', 'mini', 'fix/cold');
  const hot = candidate('hot', 'macpro', 'fix/hot');
  slots.splice(0, slots.length, cold, hot);
  pressureDecisions.set('mini', loadDecision('mini', 0.2));
  pressureDecisions.set('macpro', loadDecision('macpro', 0.95));
  reuseOutcomes.set(cold.slot, { kind: 'local-work', reason: 'dirty files' });
  slotApps.set(cold.slot, 'apps/sherpa-voice');
  slotApps.set(hot.slot, 'apps/playground');
  projectApps = { apps: ['apps/playground', 'apps/sherpa-voice'] };
  pools = [
    poolOf('mini', [[cold.slot, 'apps/sherpa-voice', true]]),
    poolOf('macpro', [[hot.slot, 'apps/playground', true]]),
  ];
  run.app = 'apps/sherpa-voice';
  expectedSlot = hot.slot;
  const appCards: AppBindingMismatchPayload[] = [];
  const result = await executeFindSlotStep(run.id, run, 0, {
    ...context,
    createEngineDecision: async (_id, reason, description, actions, payload) => {
      if (reason === 'no_suitable_slot') {
        run.decisions.push({
          id: 'operator-pick',
          type: `engine_${reason}`,
          title: 'Pick a slot',
          description,
          actions,
          createdAt: resolvedAt(),
          resolvedAt: resolvedAt(),
          resolvedAction: 'pick',
          selectionData: { slotId: hot.slot },
        });
        return 'pick';
      }
      assert.equal(reason, 'app_binding_mismatch');
      assert.ok(payload?.kind === 'app_binding_mismatch');
      appCards.push(payload);
      // The automatic choice becomes safely reusable while the card is open.
      reuseOutcomes.set(cold.slot, { kind: 'ready' });
      run.decisions.push(appAnswer(payload, 'continue'));
      return 'continue';
    },
  });
  assert.deepEqual(
    appCards.map((card) => card.slotId),
    [hot.slot],
  );
  assert.equal(appCards[0]!.operatorPick, true, 'the card records the pick for a later restart');
  assert.equal(result.outputs?.selectedSlot, hot.slot);
  assert.deepEqual(claims, [hot.slot]);
  await assertPickedSlotReplays(hot.slot);
});

test('the recorded binding is the claimed slot one, not the latest answer for another slot', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn('macpro-mmt-1');
  // Continue on macpro-mmt-1, then on macwork-mmt-1, then the run lands on macpro-mmt-1.
  const onWarm: AppBindingMismatchPayload = { ...playgroundSlotMismatch, slotId: 'macwork-mmt-1' };
  run.decisions.push(appAnswer(playgroundSlotMismatch, 'continue'), appAnswer(onWarm, 'continue'));
  const result = await executeFindSlotStep(run.id, run, 0, {
    ...context,
    createEngineDecision: async (_id, reason) => {
      throw new Error(`unexpected ${reason} decision`);
    },
  });
  assert.deepEqual(claims, ['macpro-mmt-1']);
  assert.deepEqual(result.outputs?.appBinding, playgroundSlotMismatch);
});

test('continue on kill-and-dispatch-fresh asks again when the busy slot changes owner, killing nothing', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  sherpaRunOn();
  const warm = slots[2]!;
  Object.assign(warm, {
    lifecycle: 'busy',
    agent: 'working',
    branch,
    currentRunId: 'owner-a',
    dispatchedAt: '2026-11-02T10:00:00.000Z',
  });
  nudgeCandidates = [
    {
      slot: warm,
      uncommittedCount: 0,
      uncommittedFiles: [],
      nudgeCount: 0,
      ctxPct: null,
      prMatchKind: 'branch-slug',
      riskFlags: [],
      canNudge: false,
    },
  ];
  const nudgeOwners: Array<string | null> = [];
  const appCards: AppBindingMismatchPayload[] = [];
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, {
      ...context,
      createEngineDecision: async (_id, reason, description, actions, payload, options) => {
        if (reason === 'branch_affinity_nudge') {
          assert.ok(payload?.kind === 'branch_affinity_nudge');
          const prior = [...run.decisions]
            .reverse()
            .find((decision) => decision.type === `engine_${reason}` && decision.resolvedAt);
          if (prior && options?.canReplay?.(prior)) return prior.resolvedAction!;
          nudgeOwners.push(payload.candidate.currentRunId);
          // Kill & dispatch fresh first; decline the card that shows the new owner.
          const action = nudgeOwners.length === 1 ? 'fresh' : 'abort';
          run.decisions.push({
            id: `nudge-${nudgeOwners.length}`,
            type: `engine_${reason}`,
            title: 'Nudge',
            description,
            actions,
            createdAt: resolvedAt(),
            resolvedAt: resolvedAt(),
            resolvedAction: action,
            payload,
          });
          return action;
        }
        assert.equal(reason, 'app_binding_mismatch');
        assert.ok(payload?.kind === 'app_binding_mismatch');
        appCards.push(payload);
        // The worker finishes and another run takes the slot while the card is open.
        Object.assign(warm, { currentRunId: 'owner-b', dispatchedAt: '2026-11-02T10:05:00.000Z' });
        run.decisions.push(appAnswer(payload, 'continue'));
        return 'continue';
      },
    }),
    /Aborted: branch-affinity nudge declined/,
  );
  assert.deepEqual(nudgeOwners, ['owner-a', 'owner-b'], 'a new nudge card shows the new owner');
  assert.equal(appCards.length, 1);
  assert.deepEqual(freshTeardowns, [], 'no worker was killed');
  assert.deepEqual(claims, []);
});

test('a clean scored pick is asked about at the claim, before anything touches the slot', async () => {
  reset('fix-bug', 'TAT-4137');
  sherpaRunOn();
  // F322: a clean candidate skips safe reuse, so the claim is the first gate it meets.
  cleanSlots.add('macpro-mmt-1');
  const asked: AppBindingAsk[] = [];
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, appBindingContext('abort', asked)),
    abortedOnPlayground,
  );
  assert.equal(asked.length, 1);
  assert.deepEqual(
    {
      claims: asked[0]!.claims,
      reuseCalls: asked[0]!.reuseCalls,
      freshTeardowns: asked[0]!.freshTeardowns,
      finishedReclaims: asked[0]!.finishedReclaims,
    },
    untouched,
  );
  assert.deepEqual({ claims, reuseCalls, freshTeardowns, finishedReclaims }, untouched);
  assert.equal(liveRows.has('macpro-mmt-1'), false, 'the slot row is untouched');
});

for (const pinned of [false, true]) {
  test(`continue ${pinned ? 'keeps a pinned' : 'drops an unpinned'} run's pressure preview before selecting again`, async () => {
    reset('fix-bug', 'TAT-4137');
    sherpaRunOn(pinned ? 'macpro-mmt-1' : undefined);
    cleanSlots.add('macpro-mmt-1');
    pressureRefs = true;
    run.pressureAdmissionRef = { machine: 'macpro', pressureGeneration: 'before-the-card' };
    const asked: AppBindingAsk[] = [];
    const result = await executeFindSlotStep(run.id, run, 0, appBindingContext('continue', asked));
    assert.equal(asked.length, 1);
    assert.equal(result.outputs?.selectedSlot, 'macpro-mmt-1');
    assert.deepEqual(claims, ['macpro-mmt-1']);
    // An unpinned reselect may land on another machine, so it is admitted afresh, as after a
    // lost claim; a pinned run keeps the slot and the preview it was admitted with.
    assert.equal(run.pressureAdmissionRef?.machine, pinned ? 'macpro' : undefined);
  });
}

test('a Continue on a picked slot answered after a gateway restart still claims that pick', async () => {
  reset('dev', 'TAT-9101');
  run.requestedSlotId = null;
  expectedTarget = undefined;
  const cold = candidate('cold', 'mini', 'fix/cold');
  const hot = candidate('hot', 'macpro', 'fix/hot');
  slots.splice(0, slots.length, cold, hot);
  pressureDecisions.set('mini', loadDecision('mini', 0.2));
  pressureDecisions.set('macpro', loadDecision('macpro', 0.95));
  slotApps.set(cold.slot, 'apps/sherpa-voice');
  slotApps.set(hot.slot, 'apps/playground');
  projectApps = { apps: ['apps/playground', 'apps/sherpa-voice'] };
  pools = [
    poolOf('mini', [[cold.slot, 'apps/sherpa-voice', true]]),
    poolOf('macpro', [[hot.slot, 'apps/playground', true]]),
  ];
  run.app = 'apps/sherpa-voice';
  // Before the restart: the operator picked `hot` and its app card was open. The restart lost
  // the waiter; Continue was recorded on the stored card and find-slot starts over, unpinned,
  // after the picker answer, while `cold` (the automatic choice) has become safely reusable.
  const beforeRestart = '2026-11-02T10:00:00.000Z';
  run.decisions.push(
    {
      id: 'operator-pick',
      type: 'engine_no_suitable_slot',
      title: 'Pick a slot',
      description: '',
      actions: [{ id: 'pick', label: 'Pick', style: 'primary' }],
      createdAt: beforeRestart,
      resolvedAt: beforeRestart,
      resolvedAction: 'pick',
      selectionData: { slotId: hot.slot },
    },
    appAnswer(
      {
        kind: 'app_binding_mismatch',
        slotId: hot.slot,
        runApp: 'apps/sherpa-voice',
        slotApp: 'apps/playground',
        source: 'slot',
        boundSlots: [cold.slot],
        operatorPick: true,
      },
      'continue',
    ),
  );
  run.steps[0]!.startedAt = '2026-11-02T10:10:00.000Z';
  reuseOutcomes.set(cold.slot, { kind: 'ready' });
  expectedSlot = hot.slot;
  const result = await executeFindSlotStep(run.id, run, 0, {
    ...context,
    createEngineDecision: async (_id, reason) => {
      throw new Error(`unexpected ${reason} decision`);
    },
  });
  assert.equal(result.outputs?.selectedSlot, hot.slot);
  assert.deepEqual(claims, [hot.slot]);
  assert.deepEqual(reuseCalls, [], 'the reusable automatic choice is never considered');
  await assertPickedSlotReplays(hot.slot);
});

test('fresh reuse refuses an active owner whose node lacks the requested model before touching it', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  piOnNodeA();
  const busy: SlotStatus = {
    ...candidate('busy-b', 'node-b', branch),
    lifecycle: 'busy',
    agent: 'working',
    currentRunId: 'active-owner',
  };
  slots.splice(0, slots.length, busy);
  cancelledHolder = makeRun({
    id: 'active-owner',
    project,
    slotId: busy.slot,
    status: 'reviewing',
  });
  run.slotId = busy.slot;
  run.allowedSlots = [busy.slot];
  run.engineState!.flags = { freshReuse: true };
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, context),
    /Fresh-reuse no longer valid: pi model litellm\/glm-5p3 is not listed on node-b/,
  );
  assert.deepEqual(freshTeardowns, []);
  assert.deepEqual(claims, []);
});

test('the active-owner decision card refuses fresh dispatch on a node lacking the requested model', async () => {
  reset('pr-complete', 'example-org/terminal#210');
  piOnNodeA();
  const busy: SlotStatus = {
    ...candidate('busy-b', 'node-b', branch),
    lifecycle: 'busy',
    agent: 'working',
  };
  slots.splice(0, slots.length, busy);
  nudgeCandidates = [
    {
      slot: busy,
      uncommittedCount: 0,
      uncommittedFiles: [],
      nudgeCount: 0,
      ctxPct: null,
      prMatchKind: 'branch-slug',
      riskFlags: [],
      canNudge: false,
    },
  ];
  await assert.rejects(
    executeFindSlotStep(run.id, run, 0, {
      ...context,
      createEngineDecision: async (_id, reason) => {
        assert.equal(reason, 'branch_affinity_nudge');
        return 'fresh';
      },
    }),
    /Kill & dispatch fresh refused on busy-b: pi model litellm\/glm-5p3 is not listed on node-b/,
  );
  assert.deepEqual(freshTeardowns, []);
  assert.deepEqual(claims, []);
});

test('a manual pick after an automatic retry reads the new pick rather than the retry', async () => {
  reset('dev', 'TAT-9000');
  expectedTarget = undefined;
  for (const slot of slots)
    reuseOutcomes.set(slot.slot, { kind: 'local-work', reason: 'dirty files' });
  defaultReuseOutcome = { kind: 'local-work', reason: 'dirty files' };
  expectedSlot = pickedSlot = slots[1]!.slot;
  pressureDecisions.set(slots[1]!.machine, loadDecision(slots[1]!.machine, 0.2));
  run.decisions.push({
    id: 'earlier-auto-retry',
    type: 'engine_no_suitable_slot',
    title: 'Retry',
    description: '',
    actions: [{ id: 'retry', label: 'Retry', style: 'secondary' }],
    createdAt: new Date().toISOString(),
    resolvedAt: new Date().toISOString(),
    resolvedAction: 'retry',
  });
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, pickedSlot);
  assert.equal(run.requestedSlotId, pickedSlot);
});

test('queue placement is not recorded as caller slot intent', async () => {
  reset('dev', 'queue-placement-fixture');
  expectedTarget = undefined;
  run.slotId = slots[0]!.slot;
  run.requestedSlotId = null;
  run.queuedAt = new Date().toISOString();
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.inputs?.requestedSlotId, undefined);
  assert.equal(result.outputs?.selectionMethod, 'scored');
  assert.equal(run.requestedSlotId, null);
});

test('an actual caller slot pin keeps its user-specified audit', async () => {
  reset('dev', 'caller-pin-fixture');
  expectedTarget = undefined;
  run.slotId = slots[0]!.slot;
  run.requestedSlotId = run.slotId;
  run.queuedAt = new Date().toISOString();
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.inputs?.requestedSlotId, run.requestedSlotId);
  assert.equal(result.outputs?.selectionMethod, 'user-specified');
});

for (const state of ['fresh', 'replayed'] as const) {
  test(`${state} trial forwards its frozen candidate into production dispatch preview`, async () => {
    reset('fix-bug', 'TAT-4137');
    const reference: NonNullable<Run['executionTemplate']> = {
      id: 'fix-bug/B1',
      sourceId: 'eval-candidate',
      flow: 'fix-bug',
      platforms: ['*'],
      labels: [],
      relativePath: 'fix-bug/B1.md',
      sha256: 'a'.repeat(64),
    };
    run.mode = 'autonomous';
    run.slotId = slots[0]!.slot;
    run.allowedSlots = [run.slotId];
    run.executionTemplateId = reference.id;
    run.executionTemplate = state === 'fresh' ? reference : undefined;
    run.engineState = {
      ...run.engineState,
      evalExperiment: {
        experimentId: 'local',
        experimentKey: 'local',
        experimentManifestPath: 'experiment.json',
        packagePath: 'candidate.json',
        candidateStrategyFingerprint: reference.sha256,
        trialId: 'B1',
        candidateTemplate: { path: '/fixture/inputs/candidate-template.md', reference },
      },
    };
    const result = await executeFindSlotStep(run.id, run, 0, context);
    assert.equal(result.outputs?.selectedSlot, run.slotId);
    assert.deepEqual(claims, [run.slotId]);
  });
}

test('a pinned run waits while the held-slot pass releases the cleanup its previous run left', async () => {
  // eed987a0, 12afdc85: the previous run's teardown found a process it started still exiting.
  reset('fix-bug', 'TAT-4137');
  freshPreview = true;
  expectedTarget = undefined;
  const slot = slots[0]!;
  run.slotId = slot.slot;
  // Archived already: the wait and the pass find it the same way.
  const leaver = makeRun({ id: 'leaver-run', project, status: 'done', slotId: slot.slot });
  archivedRuns.set(leaver.id, leaver);
  const hold = {
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    cleanup_run_id: leaver.id,
    held_reason: 'Process 4242 still uses the slot repository; slot teardown was skipped',
  };
  liveRows.set(slot.slot, hold);
  Object.assign(slot, { lifecycle: 'held', phase: 'occupied', currentRunId: null });
  let processExited = false;
  const releases: string[] = [];
  releaseCompleted = async (finished) => {
    releases.push(finished.id);
    if (!processExited) return { released: false };
    liveRows.set(slot.slot, {
      ...hold,
      lifecycle: 'ready',
      phase: null,
      cleanup_run_id: null,
      held_reason: null,
    });
    Object.assign(slot, { lifecycle: 'ready', phase: null });
    return { released: true };
  };
  const { reconcileOrphanedSlots } = await import('./recovery.js');
  const { isTerminalTeardownInFlight } = await import('./terminal-teardown-registry.js');
  const { retryOccupiedRunSlot } = await import('../run-lifecycle/slot-teardown.js');
  const pass = () =>
    reconcileOrphanedSlots({
      listRuns: () => ({ runs: [run] }),
      loadFleetStatus: async () => ({
        slots: [
          { slot: slot.slot, lifecycle: slot.lifecycle, phase: slot.phase, currentRunId: null },
        ],
      }),
      isTerminalTeardownInFlight,
      readSlotField: async (id, field) => liveRows.get(id)?.[field],
      getRun: (id) => (id === run.id ? run : undefined),
      updateRun: () => {},
      resetSlot: async () => assert.fail('the hold is released by its own cleanup'),
      resetSlotIf: async () => assert.fail('the hold is released by its own cleanup'),
      updateSlotStatusIf: async () => assert.fail('the hold is released by its own cleanup'),
      broadcast: () => {},
      retryOccupiedRunSlot,
      resumeInterruptedRecovery: () => assert.fail('no workspace recovery'),
    });
  let polls = 0;
  afterLoadWait = async () => {
    polls += 1;
    assert.ok(polls <= 3, 'the pin waited but the held-slot pass never released the slot');
    // One pass while the process still runs, then the process exits before the next pass.
    if (polls === 2) processExited = true;
    await pass();
  };
  const result = await executeFindSlotStep(run.id, run, 0, context);
  assert.equal(result.outputs?.selectedSlot, slot.slot);
  assert.deepEqual(claims, [slot.slot]);
  assert.deepEqual(releases, [leaver.id, leaver.id], 'the pass retried the cleanup twice');
  assert.deepEqual(loadWaits, [2_000, 2_000]);
});

test('a queue pick inside a wider allowlist does not wait for the previous run cleanup', async () => {
  reset('fix-bug', 'TAT-4137');
  freshPreview = true;
  expectedTarget = undefined;
  const slot = slots[0]!;
  Object.assign(run, {
    slotId: slot.slot,
    queuedAt: new Date().toISOString(),
    allowedSlots: [slot.slot, slots[1]!.slot],
  });
  const leaver = makeRun({ id: 'leaver-run', project, status: 'done', slotId: slot.slot });
  archivedRuns.set(leaver.id, leaver);
  liveRows.set(slot.slot, {
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    cleanup_run_id: leaver.id,
    held_reason: 'Process 4242 still uses the slot repository; slot teardown was skipped',
  });
  Object.assign(slot, { lifecycle: 'held', phase: 'occupied', currentRunId: null });
  await assert.rejects(executeFindSlotStep(run.id, run, 0, context), /slot remains occupied/);
  assert.deepEqual(loadWaits, [], 'the queue pick is refused without waiting');
});
