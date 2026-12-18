import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  buildRunResolveDecisionParams,
  type DetachedWatchDelta,
  type EvidenceAttestationApprover,
  gateParkView,
  isSlotFreedByPark,
  type MachinePauseRecoveryHandle,
  type PRStatus,
  type QueueItem,
  type ReadyGatePrPackage,
  type ResourcePressureMachine,
  type Run,
  type SlotResource,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  enqueueRestore,
  hasQueuedSameProjectWorkInItems,
  initDispatchQueue,
  listItems,
  resetDispatchQueueForTests,
  setQueueDispatchPressureCaptureForTests,
  setRestoreParkedRunExecutor,
  tryDispatchNext,
} from '../backlog/dispatch-queue.js';
import { setCachedFleetForTests } from '../fleet/state.js';
import { runResolveDecision } from '../methods/run.js';
import { gateParkResumeAcknowledgement } from '../methods/run/lifecycle-control.js';
import { computeReadyGatePackageHash } from '../run-completion/ready-gate-package.js';
import { manualTicketData } from '../run-completion/test-fixtures.js';
import { makeReadyGatePackage, retainRunFixture } from '../run-engine/test-fixtures.js';
import { createRun, deleteRun, getRun, updateRun, updateRunStep } from '../runs/store.js';
import {
  isHostPressureElevated,
  resolveEffectivePosturePolicy,
  shouldRetainWarmInfraForSameProject,
} from '../runtime-capabilities/posture.js';
import { runWithSessionOriginator } from '../security/work-originator.js';

import {
  buildColdContinuationPrompt,
  COLD_CONTINUATION_LIMITS,
  type ColdContinuationArtifacts,
} from './cold-continuation.js';
import {
  classifyPrStatusForDetachedWatch,
  type DetachedCiStatus,
  isDetachedCiWatchRun,
  pollDetachedCiWatchOnce,
  startDetachedCiWatchPoller,
} from './detached-ci-watch.js';
import {
  type MachineParkingDependencies,
  MachineParkingService,
  type ParkWorkspaceInspection,
} from './service.js';

const PROJECT = 'farmslot-farm';
const OTHER_PROJECT = 'other-oss-project';
const MACHINE = 'laptop-1';

function cleanupRun(runId: string): void {
  const existing = getRun(runId);
  if (!existing) return;
  if (!['done', 'failed', 'cancelled'].includes(existing.status)) {
    updateRun(runId, { status: 'cancelled' });
  }
  deleteRun(runId);
}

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

function makeFleet(slots: SlotStatus[]) {
  return {
    checkedAt: '2026-12-04T01:00:00.000Z',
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

function makeHandle(runId: string, slotId: string, runnerId = 'pi'): MachinePauseRecoveryHandle {
  return {
    version: 1,
    runnerId,
    contextId: `ctx-${runId}`,
    sessionId: `sess-${runId}`,
    sessionPath: `/tmp/sessions/${runId}.jsonl`,
    target: {
      session: `tmux-${slotId}`,
      window: 'worker',
      pane: '0',
      paneId: '%1',
      target: `tmux-${slotId}:worker`,
    },
    model: 'default-model',
    taskDir: `.agent/tasks/${runId}`,
    capturedAt: '2026-12-04T01:00:00.000Z',
  };
}

function makePressure(
  severity: ResourcePressureMachine['severity'],
  headroom: ResourcePressureMachine['headroom'],
): ResourcePressureMachine {
  return {
    machine: MACHINE,
    online: true,
    headroom,
    severity,
    concerns: [],
    history: [],
    slots: { total: 1, ready: 1, busy: 0, working: 0, manual: 0, disabled: 0 },
    resources: {
      total: 0,
      byStatus: {
        running: 0,
        stopped: 0,
        error: 0,
        unknown: 0,
        stale: 0,
      },
      cleanupCandidates: 0,
    },
    processAttribution: {
      truncated: false,
      ancestryTruncated: false,
      sampledProcesses: 0,
      totalProcesses: 0,
      maxEntries: 10,
      omittedGroups: 0,
      classCounts: {} as ResourcePressureMachine['processAttribution']['classCounts'],
      managedGroupCount: 0,
      managedClassCounts: {} as ResourcePressureMachine['processAttribution']['managedClassCounts'],
      groups: [],
    },
  };
}

interface Phase2Harness {
  service: MachineParkingService;
  slotOwners: Map<string, string | null>;
  slotLifecycles: Map<string, SlotStatus['lifecycle']>;
  workspaces: Map<string, ParkWorkspaceInspection>;
  branchTips: Map<string, string>;
  runnerStates: Map<string, 'running' | 'stopped' | 'unknown'>;
  resourceStatuses: Map<string, SlotResource['status']>;
  leaseStates: Map<string, { state: 'acquired' | 'released'; keepWarmUntil?: string }>;
  releaseCapabilityCalls: Array<{ capabilityId: string; keepWarm?: boolean }>;
  stopResourceCalls: Array<{ slotId: string; resourceId: string }>;
  startResourceCalls: Array<{ slotId: string; resourceId: string }>;
  warmReloadPrompts: Array<{ runId: string; prompt: string }>;
  coldReloadCalls: Array<{ runId: string; slotId: string; prompt: string }>;
  queuedSameProject: { value: boolean };
  pressureState: { value: ResourcePressureMachine | undefined };
  coldArtifacts: Map<string, ColdContinuationArtifacts>;
  portability: Map<string, 'workspace' | 'machine'>;
}

function createPhase2Harness(options: {
  slots: SlotStatus[];
  enableColdContinuation?: boolean;
  includeWarmCapability?: boolean;
  warmCapabilityKeepWarmMs?: number;
  resourceHookHealth?: boolean;
}): Phase2Harness {
  const slotOwners = new Map<string, string | null>();
  const slotLifecycles = new Map<string, SlotStatus['lifecycle']>();
  const workspaces = new Map<string, ParkWorkspaceInspection>();
  const branchTips = new Map<string, string>();
  const runnerStates = new Map<string, 'running' | 'stopped' | 'unknown'>();
  const resourceStatuses = new Map<string, SlotResource['status']>();
  const leaseStates = new Map<string, { state: 'acquired' | 'released'; keepWarmUntil?: string }>();
  const releaseCapabilityCalls: Array<{ capabilityId: string; keepWarm?: boolean }> = [];
  const stopResourceCalls: Array<{ slotId: string; resourceId: string }> = [];
  const startResourceCalls: Array<{ slotId: string; resourceId: string }> = [];
  const warmReloadPrompts: Array<{ runId: string; prompt: string }> = [];
  const coldReloadCalls: Array<{ runId: string; slotId: string; prompt: string }> = [];
  const queuedSameProject = { value: false };
  const pressureState: { value: ResourcePressureMachine | undefined } = {
    value: makePressure('ok', 'green'),
  };
  const coldArtifacts = new Map<string, ColdContinuationArtifacts>();
  const portability = new Map<string, 'workspace' | 'machine'>();
  let opCounter = 0;

  for (const slot of options.slots) {
    slotOwners.set(slot.slot, slot.currentRunId ?? null);
    slotLifecycles.set(slot.slot, slot.lifecycle);
    workspaces.set(slot.slot, { branch: 'main', headSha: 'sha-main', dirtyPaths: [] });
    if (options.includeWarmCapability) {
      resourceStatuses.set(`${slot.slot}:dev-server`, 'running');
    }
  }

  const buildFleet = () =>
    makeFleet(
      options.slots.map((slot) => ({
        ...slot,
        currentRunId: slotOwners.get(slot.slot) ?? null,
        lifecycle: slotLifecycles.get(slot.slot) ?? 'ready',
        ...(options.includeWarmCapability
          ? {
              resources: {
                'dev-server': {
                  status: resourceStatuses.get(`${slot.slot}:dev-server`) ?? 'running',
                },
              },
            }
          : {}),
      })) as SlotStatus[],
    );

  const deps: MachineParkingDependencies = {
    now: () => '2026-12-04T02:00:00.000Z',
    operationId: () => `op-p2-${++opCounter}`,
    allRuns: () => [...trackedRunIds].map((id) => getRun(id)).filter((r): r is Run => Boolean(r)),
    getRun: (runId) => getRun(runId),
    loadFleet: async () => buildFleet(),
    updatePark: (runId, park) => updateRun(runId, { park }),
    setRunSlot: (runId, slotId) => updateRun(runId, { slotId }),
    setRunDetachedCiWatch: (runId, detachedCiWatch) =>
      updateRun(runId, {
        detachedCiWatch,
        ...(!detachedCiWatch ? { detachedWatchDelta: undefined } : {}),
      }),
    resolveDetachedCiRepo: async () => 'example-org/example-repo',
    sessionPortability: (runnerId) => portability.get(runnerId) ?? 'workspace',
    projectConfigs: async () => ({}),
    resolveSlotSession: async (slotId) => `tmux-${slotId}`,
    pressureRejectedMachines: async () => new Set(),
    persistRun: async () => {},
    writeIntentJournal: async () => {},
    deleteIntentJournal: async () => {},
    loadIntentJournals: async () => [],
    emit: async () => {},
    pressure: async () => pressureState.value,
    hasQueuedSameProjectWork: async () => queuedSameProject.value,
    observeResources: async (slotId) => {
      if (!options.includeWarmCapability) return [];
      const status = resourceStatuses.get(`${slotId}:dev-server`) ?? 'running';
      return [
        {
          id: 'dev-server',
          status,
          definition: {
            id: 'dev-server',
            label: 'Dev Server',
            type: 'dev-server',
            controllable: true,
            hooks: {
              boot: 'start-dev',
              shutdown: 'stop-dev',
              ...(options.resourceHookHealth !== false ? { health: 'check-dev' } : {}),
            },
          },
        } as unknown as SlotResource,
      ];
    },
    capabilityStatus: async (slotId) => {
      if (!options.includeWarmCapability) {
        return {
          slotId,
          project: PROJECT,
          catalog: [],
          leases: [],
          proofPlans: {},
          events: [],
          warnings: [],
        };
      }
      const ownerId = slotOwners.get(slotId) ?? [...trackedRunIds][0] ?? 'run-1';
      const leaseState = leaseStates.get(slotId) ?? { state: 'acquired' as const };
      return {
        slotId,
        project: PROJECT,
        catalog: [
          {
            id: 'cap-dev-server',
            label: 'Dev Server',
            cost: { class: 'high', memoryMb: 1024 },
            ...(options.warmCapabilityKeepWarmMs
              ? { keepWarmMs: options.warmCapabilityKeepWarmMs }
              : {}),
            actions: {
              acquire: { kind: 'resource', resourceId: 'dev-server' },
              release: { kind: 'resource', resourceId: 'dev-server' },
            },
            affectedResources: [
              { resourceId: 'dev-server', ownership: 'capability', releaseEffect: 'stop' },
            ],
            releaseEffects: ['stops dev server'],
            dependencies: [],
          },
        ] as unknown as Awaited<
          ReturnType<MachineParkingDependencies['capabilityStatus']>
        >['catalog'],
        leases: [
          {
            id: `lease-${slotId}`,
            slotId,
            capabilityId: 'cap-dev-server',
            state: leaseState.state,
            owner: { runId: ownerId },
            parameters: {},
            health: { state: 'healthy', checkedAt: '2026-12-04T01:00:00.000Z' },
            dependencyLeaseIds: [],
            updatedAt: '2026-12-04T01:00:00.000Z',
            ...(leaseState.keepWarmUntil ? { keepWarmUntil: leaseState.keepWarmUntil } : {}),
          },
        ] as unknown as Awaited<
          ReturnType<MachineParkingDependencies['capabilityStatus']>
        >['leases'],
        proofPlans: {
          [ownerId]: {
            requirements: [
              { capabilityId: 'cap-dev-server', reason: 'dev preview', mode: 'state' },
            ],
          },
        } as unknown as Awaited<
          ReturnType<MachineParkingDependencies['capabilityStatus']>
        >['proofPlans'],
        events: [],
        warnings: [],
      };
    },
    releaseCapability: async ({ slotId, leaseId, capabilityId, keepWarm }) => {
      releaseCapabilityCalls.push({ capabilityId, keepWarm });
      if (keepWarm) {
        leaseStates.set(slotId, {
          state: 'released',
          keepWarmUntil: '2026-12-04T02:15:00.000Z',
        });
      } else {
        leaseStates.set(slotId, { state: 'released' });
        resourceStatuses.set(`${slotId}:dev-server`, 'stopped');
      }
      return {
        ok: true,
        released: [{ id: leaseId, capabilityId } as never],
        retained: [],
        failures: [],
        effects: [],
      };
    },
    acquireCapability: async ({ slotId, capabilityId }) => {
      leaseStates.set(slotId, { state: 'acquired' });
      resourceStatuses.set(`${slotId}:dev-server`, 'running');
      return {
        ok: true,
        lease: { id: `lease-reacquired-${slotId}`, capabilityId } as never,
        dependencyLeases: [],
        idempotent: false,
      };
    },
    inspectRunnerReload: async (run) => ({
      runnerId: run.metrics.runner ?? 'pi',
      supported: true,
    }),
    inspectParkWorkspace: async (run) =>
      workspaces.get(run.slotId!) ?? { branch: 'main', headSha: 'sha-main', dirtyPaths: [] },
    detachParkedWorkspace: async (run, expected) => {
      const ws = workspaces.get(run.slotId!);
      const hasDirty = Boolean(ws?.dirtyPaths.length);
      workspaces.set(run.slotId!, {
        branch: null,
        headSha: expected.headSha,
        dirtyPaths: [],
      });
      if (hasDirty) {
        return {
          wipRef: `refs/farmslot/parked-wip/${run.id}`,
          wipSha: `sha-wip-${run.id}`,
          baseSha: expected.headSha,
        };
      }
      return undefined;
    },
    reattachParkedWorkspace: async (run, workspace) => {
      const tip = branchTips.get(`${run.slotId!}:${workspace.branch}`);
      const expectedBase = workspace.baseSha ?? workspace.headSha;
      if (tip !== expectedBase) {
        throw new Error(
          `branch '${workspace.branch}' tip ${tip ?? 'missing'} diverged from ${expectedBase}`,
        );
      }
      workspaces.set(run.slotId!, {
        branch: workspace.branch,
        headSha: workspace.headSha,
        dirtyPaths: workspace.wipRef ? [' M src/restored-wip.ts'] : [],
      });
    },
    freeSlotOwnership: async ({ slotId, runId }) => {
      if (slotOwners.get(slotId) !== runId) return false;
      slotOwners.set(slotId, null);
      slotLifecycles.set(slotId, 'ready');
      return true;
    },
    claimSlotOwnership: async (run, slotId) => {
      if (slotOwners.get(slotId)) return false;
      slotOwners.set(slotId, run.id);
      slotLifecycles.set(slotId, 'busy');
      return true;
    },
    preservedBranchTip: async (run, workspace) =>
      branchTips.get(`${run.slotId!}:${workspace.branch}`) ?? null,
    inspectParkHost: async (_run, handle) => ({
      ok: true,
      disposition: 'rehost',
      recoveryHandle: handle,
    }),
    rehostParkTarget: async (_run, handle) => ({
      ok: true,
      disposition: 'rehost',
      recoveryHandle: handle,
    }),
    rebindAgentContextTarget: async () => {},
    recordParkRestoredPosture: async () => {},
    slotRow: async (slotId) => ({
      slot_epoch: 1,
      slot: slotId,
      current_run_id: slotOwners.get(slotId) ?? null,
      lifecycle: slotLifecycles.get(slotId) ?? 'ready',
      phase: null,
      handoff_run_id: null,
    }),
    resolveRecoveryHandle: async (run) =>
      makeHandle(run.id, run.slotId!, run.metrics.runner ?? 'pi'),
    inspectRecoveryHandle: async () => {},
    pauseRun: async (runId) => {
      const current = getRun(runId)!;
      if (current.status === 'monitoring' || current.status === 'ci-watching') {
        updateRun(runId, { status: 'paused' });
      }
    },
    resumeRun: async (runId) => {
      const current = getRun(runId)!;
      const gateAck = gateParkResumeAcknowledgement(current, () => '2026-12-04T02:05:00.000Z');
      if (gateAck) return gateAck;
      const prev = current.engineState?.generation ?? 0;
      const next = prev + 1;
      const runningStep = current.steps.find((s) => s.status === 'running');
      const nextStatus = runningStep?.name === 'ci-watch' ? 'ci-watching' : 'monitoring';
      const updated = updateRun(runId, {
        status: nextStatus,
        engineState: { ...(current.engineState ?? {}), generation: next },
      });
      return {
        run: updated,
        previousGeneration: prev,
        generation: next,
        stepName: runningStep?.name ?? 'ci-watch',
        status: nextStatus,
        acknowledgedAt: '2026-12-04T02:05:00.000Z',
      };
    },
    stopRunner: async (run) => {
      runnerStates.set(run.id, 'stopped');
    },
    reloadRunner: async (run, handle, prompt) => {
      warmReloadPrompts.push({ runId: run.id, prompt });
      runnerStates.set(run.id, 'running');
      return {
        sessionId: handle.sessionId,
        live: true,
        acknowledgement: {
          kind: 'structured',
          source: 'test-warm-reload',
          reason: 'warm session resumed',
          turnToken: 'warm-turn-1',
        },
        acceptedAt: '2026-12-04T02:05:00.000Z',
      };
    },
    runnerRunning: async (run) => runnerStates.get(run.id) ?? 'stopped',
    stopResource: async (slotId, resourceId) => {
      stopResourceCalls.push({ slotId, resourceId });
      resourceStatuses.set(`${slotId}:${resourceId}`, 'stopped');
      return { ok: true };
    },
    startResource: async (slotId, resourceId) => {
      startResourceCalls.push({ slotId, resourceId });
      resourceStatuses.set(`${slotId}:${resourceId}`, 'running');
      return { ok: true };
    },
    ...(options.enableColdContinuation
      ? {
          inspectColdContinuationHost: async (_run, handle) => ({
            ok: true,
            disposition: 'rehost',
            recoveryHandle: handle,
          }),
          rehostColdContinuationTarget: async (_run, handle) => ({
            ok: true,
            disposition: 'rehost',
            recoveryHandle: handle,
          }),
          readColdContinuationArtifacts: async (run) => coldArtifacts.get(run.id) ?? {},
          reloadColdContinuation: async (run, _handle, prompt) => {
            coldReloadCalls.push({ runId: run.id, slotId: run.slotId!, prompt });
            runnerStates.set(run.id, 'running');
            return {
              sessionId: `cold-session-${run.id}`,
              live: true,
              acknowledgement: {
                kind: 'structured',
                source: 'cold-continuation',
                reason: `fresh Tier-2 turn launched on ${run.slotId}`,
                turnToken: `cold-turn-${run.id}`,
              },
              acceptedAt: '2026-12-04T02:05:00.000Z',
            };
          },
        }
      : {}),
  };

  return {
    service: new MachineParkingService(deps),
    slotOwners,
    slotLifecycles,
    workspaces,
    branchTips,
    runnerStates,
    resourceStatuses,
    leaseStates,
    releaseCapabilityCalls,
    stopResourceCalls,
    startResourceCalls,
    warmReloadPrompts,
    coldReloadCalls,
    queuedSameProject,
    pressureState,
    coldArtifacts,
    portability,
  };
}

const trackedRunIds = new Set<string>();

function createTrackedRun(params: Parameters<typeof createRun>[0]): Run {
  const run = createRun(params);
  trackedRunIds.add(run.id);
  return run;
}

function cleanupTrackedRuns(): void {
  for (const id of trackedRunIds) cleanupRun(id);
  trackedRunIds.clear();
}

// ─── Deliverable 1: Detached CI / PR Watch While Parked ───

test('Detached CI watch: ci-watching parks with 0 slots held, lets run 2 use slot, and settles cleanly on green CI with 0 re-acquisition', async (t) => {
  t.after(() => cleanupTrackedRuns());

  const slot1 = makeSlot({ slot: 'laptop-1-slot-1', lifecycle: 'busy' });
  const h = createPhase2Harness({ slots: [slot1] });

  const run1 = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-501',
    slotId: slot1.slot,
    runner: 'claude',
  });
  updateRun(run1.id, {
    status: 'ci-watching',
    prNumber: 501,
    branch: 'feat/task-501',
    links: [{ label: 'PR #501', url: 'https://github.com/example-org/example-repo/pull/501' }],
    steps: [{ name: 'ci-watch', status: 'running' }],
    engineState: { generation: 2 },
  });
  h.slotOwners.set(slot1.slot, run1.id);
  h.workspaces.set(slot1.slot, { branch: 'feat/task-501', headSha: 'sha-501', dirtyPaths: [] });
  h.branchTips.set(`${slot1.slot}:feat/task-501`, 'sha-501');
  h.runnerStates.set(run1.id, 'running');

  // Park run1 in release (free-slot) mode.
  const preview = await h.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [run1.id] },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, true);

  const parked = await h.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: run1.id, generation: 2 }],
    operationId: 'park-ci-501',
  });
  assert.equal(parked.ok, true);

  const parkedRun = getRun(run1.id)!;
  assert.equal(isSlotFreedByPark(parkedRun), true);
  assert.equal(parkedRun.park?.detachedCiWatch, true);
  assert.equal(parkedRun.detachedCiWatch, true);
  assert.equal(parkedRun.park?.detachedCiPrNumber, 501);
  assert.equal(parkedRun.park?.detachedCiRepo, 'example-org/example-repo');
  assert.equal(gateParkView(parkedRun)?.detachedCiWatch, true);
  assert.equal(isDetachedCiWatchRun(parkedRun), true);
  assert.equal(h.slotOwners.get(slot1.slot), null, 'physical slot is free');

  // Run 2 claims the freed slot while run 1 watches CI off-slot.
  const run2 = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-502',
    slotId: slot1.slot,
    runner: 'claude',
  });
  h.slotOwners.set(slot1.slot, run2.id);
  h.slotLifecycles.set(slot1.slot, 'busy');

  let currentCiState: DetachedCiStatus = { state: 'pending' };
  const enqueuedRestores: Array<{ runId: string; trigger: string }> = [];
  const emittedEvents: string[] = [];

  const watchDeps = {
    allRuns: () => [...trackedRunIds].map((id) => getRun(id)).filter((r): r is Run => Boolean(r)),
    getRun,
    updateRun,
    updateRunStep,
    persistRun: async () => {},
    emit: (event: string) => {
      emittedEvents.push(event);
    },
    enqueueRestore: (params: { runId: string; trigger: string }) => {
      enqueuedRestores.push(params);
      return { id: 'q-restore-unused' };
    },
    fetchStatus: async () => currentCiState,
    now: () => '2026-12-04T02:10:00.000Z',
  };

  // Poll 1: CI still pending -> run 1 stays parked with 0 slots.
  const tick1 = await pollDetachedCiWatchOnce(watchDeps);
  assert.deepEqual(tick1, { polled: 1, settled: 0, restored: 0, pending: 1, errors: 0 });
  assert.equal(getRun(run1.id)?.park?.detachedCiWatch, true);

  // Poll 2: CI green -> run 1 settles to `done` with 0 slot re-acquisition!
  currentCiState = { state: 'passed', summary: 'All 4 CI check(s) passed' };
  const tick2 = await pollDetachedCiWatchOnce(watchDeps);
  assert.deepEqual(tick2, { polled: 1, settled: 1, restored: 0, pending: 0, errors: 0 });

  const settled = getRun(run1.id)!;
  assert.equal(settled.status, 'done');
  assert.equal(settled.metrics.outcome, 'success');
  assert.equal(settled.detachedCiWatch, false);
  assert.equal(settled.park?.detachedCiWatch, false);
  assert.equal(settled.park?.phase, 'restored');
  assert.equal(isSlotFreedByPark(settled), false);
  assert.equal(settled.steps.find((s) => s.name === 'ci-watch')?.status, 'done');
  assert.equal(enqueuedRestores.length, 0, 'zero slot re-acquisitions needed');
  assert.equal(h.slotOwners.get(slot1.slot), run2.id, 'run 2 was never disturbed');
  assert.ok(emittedEvents.includes('run.completed'));

  // Poll 3: zero runs detached-watching -> zero-cost no-op (fetcher not called).
  let fetcherCalled = false;
  const tick3 = await pollDetachedCiWatchOnce({
    ...watchDeps,
    fetchStatus: async () => {
      fetcherCalled = true;
      return { state: 'pending' };
    },
  });
  assert.deepEqual(tick3, { polled: 0, settled: 0, restored: 0, pending: 0, errors: 0 });
  assert.equal(fetcherCalled, false);
});

test('Detached CI watch: CI pass transitions to needs-decision when a final operator gate is configured (0 slot re-acquisition)', async (t) => {
  t.after(() => cleanupTrackedRuns());

  const run = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-503',
    slotId: 'laptop-1-slot-1',
    runner: 'claude',
  });
  updateRun(run.id, {
    status: 'paused',
    prNumber: 503,
    detachedCiWatch: true,
    steps: [{ name: 'ci-watch', status: 'running' }],
    park: {
      version: 1,
      operationId: 'op-gate',
      previewId: 'prev-gate',
      runId: run.id,
      generation: 1,
      machine: MACHINE,
      slotId: 'laptop-1-slot-1',
      mode: 'release',
      phase: 'parked',
      slotDisposition: 'freed',
      slotFreedAt: '2026-12-04T02:00:00.000Z',
      detachedCiWatch: true,
      detachedCiPrNumber: 503,
      prePauseStatus: 'ci-watching',
      prePauseCurrentStep: { index: 0, name: 'ci-watch', status: 'running' },
      resourceManifest: {
        capturedAt: '2026-12-04T02:00:00.000Z',
        resources: [],
        capabilityLeases: [],
      },
      recoveryHandle: makeHandle(run.id, 'laptop-1-slot-1', 'claude'),
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: '2026-12-04T02:00:00.000Z',
      updatedAt: '2026-12-04T02:00:00.000Z',
    },
  });

  const result = await pollDetachedCiWatchOnce({
    allRuns: () => [getRun(run.id)!],
    getRun,
    updateRun,
    updateRunStep,
    persistRun: async () => {},
    emit: () => {},
    enqueueRestore: () => {
      throw new Error('should not enqueue restore on green CI');
    },
    fetchStatus: async () => ({ state: 'passed', summary: 'CI passed' }),
    requiresFinalOperatorGate: () => true,
    now: () => '2026-12-04T02:15:00.000Z',
  });

  assert.equal(result.settled, 1);
  const after = getRun(run.id)!;
  assert.equal(after.status, 'needs-decision');
  assert.equal(after.detachedCiWatch, false);
  assert.equal(after.park?.detachedCiWatch, false);
  assert.equal(
    isSlotFreedByPark(after),
    true,
    'still holds 0 physical slots while awaiting operator',
  );
});

test('Phase 2 Exit Gate: ci-watching run parks, run 2 uses slot, detached poller detects CI failure, auto-enqueues restore, and reloads with failure delta', async (t) => {
  t.after(() => {
    resetDispatchQueueForTests();
    setQueueDispatchPressureCaptureForTests(undefined);
    setRestoreParkedRunExecutor(null);
    cleanupTrackedRuns();
  });

  resetDispatchQueueForTests();
  setQueueDispatchPressureCaptureForTests(async () => new Map());

  const slot1 = makeSlot({ slot: 'laptop-1-slot-1', lifecycle: 'busy' });
  const h = createPhase2Harness({ slots: [slot1] });

  const run1 = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-601',
    slotId: slot1.slot,
    runner: 'claude',
  });
  updateRun(run1.id, {
    status: 'ci-watching',
    prNumber: 601,
    branch: 'feat/task-601',
    steps: [{ name: 'ci-watch', status: 'running' }],
    engineState: { generation: 1 },
  });
  h.slotOwners.set(slot1.slot, run1.id);
  h.workspaces.set(slot1.slot, { branch: 'feat/task-601', headSha: 'sha-601', dirtyPaths: [] });
  h.branchTips.set(`${slot1.slot}:feat/task-601`, 'sha-601');
  h.runnerStates.set(run1.id, 'running');

  // 1. Park run 1 on ci-watching -> slot 1 freed, detached CI watch enabled.
  const preview = await h.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [run1.id] },
  });
  const parked = await h.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: run1.id, generation: 1 }],
    operationId: 'park-ci-601',
  });
  assert.equal(parked.ok, true);
  assert.equal(getRun(run1.id)?.park?.detachedCiWatch, true);
  assert.equal(h.slotOwners.get(slot1.slot), null);

  // 2. Run 2 takes the freed slot.
  const run2 = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-602',
    slotId: slot1.slot,
    runner: 'claude',
  });
  h.slotOwners.set(slot1.slot, run2.id);
  h.slotLifecycles.set(slot1.slot, 'busy');
  setCachedFleetForTests(
    makeFleet([makeSlot({ slot: slot1.slot, lifecycle: 'busy', currentRunId: run2.id })]),
  );

  // Wire dispatch queue restore executor to our harness service.
  initDispatchQueue(
    () => {},
    async () => {},
    async (item) => {
      const res = await h.service.restoreRun(item.restoreRunId!);
      return res.ok
        ? { ok: true }
        : { ok: false, retryable: true, code: res.code, reason: res.reason };
    },
  );

  // 3. Detached CI poller detects a CI failure -> records delta & auto-enqueues restore!
  const poller = startDetachedCiWatchPoller({
    intervalMs: 60_000,
    deps: {
      allRuns: () => [getRun(run1.id)!],
      getRun,
      updateRun,
      updateRunStep,
      persistRun: async () => {},
      emit: () => {},
      enqueueRestore: (params) => enqueueRestore({ ...params, autoDispatch: false }),
      fetchStatus: async () => ({
        state: 'ci-failed',
        summary: 'CI failed: unit-tests',
        details: '- unit-tests (https://ci.example/jobs/99)',
        failedChecks: ['unit-tests'],
      }),
      now: () => '2026-12-04T02:20:00.000Z',
    },
  });
  t.after(() => poller.stop());

  const pollResult = await poller.pollNow();
  assert.deepEqual(pollResult, { polled: 1, settled: 0, restored: 1, pending: 0, errors: 0 });

  const afterFail = getRun(run1.id)!;
  assert.equal(afterFail.detachedCiWatch, false);
  assert.equal(afterFail.park?.detachedCiWatch, false);
  assert.equal(afterFail.park?.restorePending, true);
  assert.equal(afterFail.park?.restoreTrigger, 'ci-failed');
  assert.equal(afterFail.detachedWatchDelta?.kind, 'ci-failed');
  assert.match(afterFail.detachedWatchDelta?.summary ?? '', /unit-tests/);
  assert.equal(gateParkView(afterFail)?.detachedWatchDelta?.kind, 'ci-failed');

  const queuedItems = listItems().filter((i) => i.kind === 'restore' && i.restoreRunId === run1.id);
  assert.equal(queuedItems.length, 1);
  assert.equal(queuedItems[0]?.restoreTrigger, 'ci-failed');

  // 4. Run 2 completes and frees slot 1 -> dispatch loop automatically reloads run 1 with failure delta!
  updateRun(run2.id, { status: 'done' });
  h.slotOwners.set(slot1.slot, null);
  h.slotLifecycles.set(slot1.slot, 'ready');
  setCachedFleetForTests(
    makeFleet([makeSlot({ slot: slot1.slot, lifecycle: 'ready', currentRunId: null })]),
  );

  await tryDispatchNext();

  const restoredRun = getRun(run1.id)!;
  assert.equal(restoredRun.status, 'ci-watching');
  assert.equal(restoredRun.park?.phase, 'restored');
  assert.equal(h.slotOwners.get(slot1.slot), run1.id);
  assert.equal(h.warmReloadPrompts.length, 1);
  assert.match(h.warmReloadPrompts[0]!.prompt, /CI failed: unit-tests/);
  assert.match(h.warmReloadPrompts[0]!.prompt, /https:\/\/ci\.example\/jobs\/99/);
});

test('Detached CI watch: classifies PR review feedback and keeps manual orchestration pause free of detachedCiWatch', async (t) => {
  t.after(() => cleanupTrackedRuns());

  const prWithReviewFeedback = {
    pr: 707,
    title: 'Fix auth retry',
    summary: null,
    repo: 'example-org/example-repo',
    headRef: 'fix/auth',
    project: PROJECT,
    slot: null,
    session: null,
    checks: [{ name: 'lint', status: 'pass', watchName: 'lint' }],
    checkSummary: { passed: 1, failed: 0, pending: 0, skipped: 0, total: 1 },
    allPassed: true,
    anyFailed: false,
    failedNames: [],
    botComments: [],
    actionableBotComments: [
      {
        author: 'reviewer-bot',
        label: 'review',
        action: 'fix',
        bodyPreview: 'Handle null token before refresh',
        createdAt: '2026-12-04T02:00:00.000Z',
        source: 'github',
        workerResponded: false,
      },
    ],
    prState: 'OPEN',
    merged: false,
    mergeable: 'MERGEABLE',
    mergeConflict: false,
    reviewDecision: 'CHANGES_REQUESTED',
    recommendation: 'NEEDS_ATTENTION',
  } as PRStatus;

  const classified = classifyPrStatusForDetachedWatch(prWithReviewFeedback);
  assert.equal(classified.state, 'review-feedback');
  assert.match(classified.summary, /actionable PR review comment/);

  // Explicit manual orchestration pause (mode: 'orchestration') must NOT set detachedCiWatch.
  const slot1 = makeSlot({ slot: 'laptop-1-slot-1', lifecycle: 'busy' });
  const h = createPhase2Harness({ slots: [slot1] });
  const run = createTrackedRun({
    flowType: 'dev',
    mode: 'interactive',
    project: PROJECT,
    ticketOrPr: 'TASK-708',
    slotId: slot1.slot,
    runner: 'claude',
  });
  updateRun(run.id, {
    status: 'ci-watching',
    prNumber: 708,
    steps: [{ name: 'ci-watch', status: 'running' }],
    engineState: { generation: 1 },
  });
  h.slotOwners.set(slot1.slot, run.id);

  const preview = await h.service.preview({
    machine: MACHINE,
    mode: 'orchestration',
    selector: { kind: 'include', runIds: [run.id] },
  });
  const paused = await h.service.execute({
    machine: MACHINE,
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: run.id, generation: 1 }],
    operationId: 'manual-orch-pause',
  });
  assert.equal(paused.ok, true);
  assert.equal(getRun(run.id)?.park?.detachedCiWatch, undefined);
  assert.equal(getRun(run.id)?.detachedCiWatch, undefined);
});

// ─── Deliverable 2: Two-Tier Portable Run Reload (Tier-2 Cold Continuation) ───

test('Tier-2 Portable Cold Continuation: workspace-scoped runner re-homes cleanly onto sibling slot with WIP snapshot and bounded HANDOFF.md/delta prompt', async (t) => {
  t.after(() => cleanupTrackedRuns());

  const slot1 = makeSlot({ slot: 'laptop-1-slot-1', lifecycle: 'busy' });
  const slot2 = makeSlot({ slot: 'laptop-1-slot-2', lifecycle: 'ready' });
  const h = createPhase2Harness({ slots: [slot1, slot2], enableColdContinuation: true });
  h.portability.set('pi', 'workspace');

  const run = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-801',
    slotId: slot1.slot,
    runner: 'pi',
  });
  updateRun(run.id, {
    status: 'needs-decision',
    prNumber: 801,
    branch: 'feat/task-801',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'done' },
      { name: 'human-gate', status: 'running' },
    ],
    engineState: { generation: 3 },
  });
  h.slotOwners.set(slot1.slot, run.id);
  h.workspaces.set(slot1.slot, {
    branch: 'feat/task-801',
    headSha: 'sha-801',
    dirtyPaths: [' M src/feature.ts'],
  });
  h.branchTips.set(`${slot1.slot}:feat/task-801`, 'sha-801');
  h.branchTips.set(`${slot2.slot}:feat/task-801`, 'sha-801');
  h.runnerStates.set(run.id, 'running');
  h.coldArtifacts.set(run.id, {
    handoffMd: 'Implemented parser changes; remaining task is updating snapshot tests.',
    signalJson: JSON.stringify({ status: 'blocked', summary: 'Awaiting operator confirmation' }),
    checklistSummary: '- [x] Step 1\n- [ ] Step 2',
    diffStat: ' src/feature.ts | 42 ++++++++++++++++++++++++++++++++++++++++++\n 1 file changed',
  });

  // Park on slot-1 (captures WIP snapshot & frees slot-1).
  const parkPreview = await h.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [run.id] },
  });
  assert.equal(parkPreview.runs[0]?.eligibility.eligible, true);
  const parkExec = await h.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: parkPreview.previewId,
    reviewedTargets: [{ runId: run.id, generation: 3 }],
    operationId: 'park-tier2-801',
  });
  assert.equal(parkExec.ok, true);
  assert.ok(getRun(run.id)?.park?.preservedWorkspace?.wipRef);

  // Inject a detached watch delta to prove wakeup delta flows into the Tier-2 prompt.
  const delta: DetachedWatchDelta = {
    kind: 'review-feedback',
    summary: 'Reviewer requested edge-case guard',
    detectedAt: '2026-12-04T02:25:00.000Z',
    details: '- reviewer: add empty-input check',
  };
  updateRun(run.id, {
    park: {
      ...getRun(run.id)!.park!,
      detachedWatchDelta: delta,
      restoreTrigger: 'review-feedback',
    },
  });

  // Another run occupies slot-1, forcing a cross-slot re-home onto slot-2.
  h.slotOwners.set(slot1.slot, 'run-occupant');
  h.slotLifecycles.set(slot1.slot, 'busy');

  // Restore via Tier-2 cold continuation onto slot-2!
  const restoreResult = await h.service.restoreRun(run.id);
  assert.equal(restoreResult.ok, true, JSON.stringify(restoreResult));
  assert.equal(restoreResult.slotId, slot2.slot);

  const restored = getRun(run.id)!;
  assert.equal(restored.slotId, slot2.slot);
  assert.equal(restored.prNumber, 801, 'PR linkage preserved across Tier-2 reload');
  assert.equal(restored.park?.phase, 'restored');
  assert.equal(restored.park?.reloadTier, 'cold-continuation');
  assert.equal(restored.park?.rehome?.fromSlotId, slot1.slot);
  assert.equal(restored.park?.rehome?.toSlotId, slot2.slot);
  assert.equal(gateParkView(restored)?.reloadTier, 'cold-continuation');
  assert.equal(h.slotOwners.get(slot2.slot), run.id);
  assert.equal(h.workspaces.get(slot2.slot)?.branch, 'feat/task-801');
  assert.deepEqual(h.workspaces.get(slot2.slot)?.dirtyPaths, [' M src/restored-wip.ts']);

  assert.equal(h.coldReloadCalls.length, 1);
  assert.equal(h.warmReloadPrompts.length, 0);
  const prompt = h.coldReloadCalls[0]!.prompt;
  assert.match(prompt, /Tier-2 portable cold continuation/);
  assert.match(prompt, /HANDOFF\.md/);
  assert.match(prompt, /Implemented parser changes/);
  assert.match(prompt, /SIGNAL\.json/);
  assert.match(prompt, /Working Tree Diff/);
  assert.match(prompt, /Reviewer requested edge-case guard/);
  assert.match(prompt, /Preserved branch: feat\/task-801 @ sha-801/);
});

test('Tier-2 Portable Cold Continuation: fails closed when target branch tip diverged or tree is dirty, and bounds prompt size', async (t) => {
  t.after(() => cleanupTrackedRuns());

  const slot1 = makeSlot({ slot: 'laptop-1-slot-1', lifecycle: 'busy' });
  const slot2 = makeSlot({ slot: 'laptop-1-slot-2', lifecycle: 'ready' });
  const h = createPhase2Harness({ slots: [slot1, slot2], enableColdContinuation: true });
  h.portability.set('cursor', 'workspace');

  const run = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-802',
    slotId: slot1.slot,
    runner: 'cursor',
  });
  updateRun(run.id, {
    status: 'blocked',
    branch: 'feat/task-802',
    steps: [{ name: 'monitor', status: 'running' }],
    engineState: { generation: 1 },
  });
  h.slotOwners.set(slot1.slot, run.id);
  h.workspaces.set(slot1.slot, { branch: 'feat/task-802', headSha: 'sha-802', dirtyPaths: [] });
  h.branchTips.set(`${slot1.slot}:feat/task-802`, 'sha-802');
  h.runnerStates.set(run.id, 'running');

  const parkPreview = await h.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [run.id] },
  });
  await h.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: parkPreview.previewId,
    reviewedTargets: [{ runId: run.id, generation: 1 }],
    operationId: 'park-tier2-802',
  });

  // Occupy slot-1 and diverge branch tip on slot-2 -> must fail closed!
  h.slotOwners.set(slot1.slot, 'run-other');
  h.slotLifecycles.set(slot1.slot, 'busy');
  h.branchTips.set(`${slot2.slot}:feat/task-802`, 'sha-diverged-externally');

  const refusedDiverged = await h.service.restoreRun(run.id);
  assert.equal(refusedDiverged.ok, false);
  assert.equal(refusedDiverged.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(refusedDiverged.reason, /sha-diverged-externally/);
  assert.equal(h.slotOwners.get(slot2.slot), null, 'slot-2 untouched on diverged branch');

  // Fix branch tip but dirty slot-2 -> must still fail closed!
  h.branchTips.set(`${slot2.slot}:feat/task-802`, 'sha-802');
  h.workspaces.set(slot2.slot, {
    branch: 'main',
    headSha: 'sha-main',
    dirtyPaths: [' M uncommitted.ts'],
  });
  const refusedDirty = await h.service.restoreRun(run.id);
  assert.equal(refusedDirty.ok, false);
  assert.equal(refusedDirty.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(refusedDirty.reason, /uncommitted/);

  // Prompt truncation bound check.
  const boundedPrompt = buildColdContinuationPrompt({
    run: getRun(run.id)!,
    record: getRun(run.id)!.park!,
    artifacts: {
      handoffMd: 'H'.repeat(20_000),
      signalJson: 'S'.repeat(10_000),
      checklistSummary: 'C'.repeat(10_000),
      diffStat: 'D'.repeat(10_000),
    },
  });
  assert.ok(
    boundedPrompt.length <= COLD_CONTINUATION_LIMITS.maxPromptChars,
    `prompt length ${boundedPrompt.length} exceeded cap ${COLD_CONTINUATION_LIMITS.maxPromptChars}`,
  );
  assert.match(boundedPrompt, /\.\.\.\[truncated\]\.\.\./);
});

// ─── Deliverable 3: Warm-Infra Affinity Across Back-to-Back Same-Project Runs ───

test('Warm-infra affinity: retains warm infra for queued same-project work under normal pressure, and sheds on project switch, empty queue, or elevated pressure', async (t) => {
  t.after(() => cleanupTrackedRuns());

  // Pure helper checks.
  const queueItems: QueueItem[] = [
    {
      id: 'q-1',
      kind: 'dispatch',
      flowType: 'dev',
      project: PROJECT,
      ticketOrPr: 'TASK-900',
      priority: 10,
      createdAt: '2026-12-04T01:00:00.000Z',
      status: 'queued',
    },
  ];
  assert.equal(hasQueuedSameProjectWorkInItems(queueItems, PROJECT, MACHINE), true);
  assert.equal(hasQueuedSameProjectWorkInItems(queueItems, OTHER_PROJECT, MACHINE), false);
  assert.equal(hasQueuedSameProjectWorkInItems([], PROJECT, MACHINE), false);
  assert.equal(isHostPressureElevated(makePressure('ok', 'green')), false);
  assert.equal(isHostPressureElevated(makePressure('warn', 'green')), true);
  assert.equal(isHostPressureElevated(makePressure('ok', 'yellow')), true);
  assert.equal(
    shouldRetainWarmInfraForSameProject({
      queuedSameProject: true,
      pressure: makePressure('ok', 'green'),
    }),
    true,
  );
  assert.equal(
    shouldRetainWarmInfraForSameProject({
      queuedSameProject: true,
      pressure: makePressure('warn', 'yellow'),
    }),
    false,
  );

  // Posture policy check for parked posture under warm-infra affinity.
  const warmPolicy = resolveEffectivePosturePolicy({
    posture: 'parked',
    retainWarmInfraForSameProject: true,
    catalog: [
      {
        id: 'cap-sim',
        label: 'Simulator',
        cost: { class: 'high', memoryMb: 2048 },
        keepWarmMs: 300_000,
        actions: {
          acquire: { kind: 'resource', resourceId: 'sim' },
          release: { kind: 'resource', resourceId: 'sim' },
        },
        releaseEffects: ['stops simulator'],
        dependencies: [],
      } as never,
    ],
    proofRequirements: [],
    capabilityIds: ['cap-sim'],
  });
  assert.equal(warmPolicy.perCapability.get('cap-sim')?.desired, 'warm');

  // Integration Case A: Same-project queued work + normal pressure -> retain warm infra!
  const slotA = makeSlot({ slot: 'laptop-1-slot-a', lifecycle: 'busy' });
  const hWarm = createPhase2Harness({
    slots: [slotA],
    includeWarmCapability: true,
    warmCapabilityKeepWarmMs: 300_000,
  });
  hWarm.queuedSameProject.value = true;
  hWarm.pressureState.value = makePressure('ok', 'green');

  const runA = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-901',
    slotId: slotA.slot,
    runner: 'claude',
  });
  updateRun(runA.id, {
    status: 'needs-decision',
    branch: 'feat/task-901',
    steps: [{ name: 'human-gate', status: 'running' }],
    engineState: { generation: 1 },
  });
  hWarm.slotOwners.set(slotA.slot, runA.id);
  hWarm.workspaces.set(slotA.slot, { branch: 'feat/task-901', headSha: 'sha-901', dirtyPaths: [] });
  hWarm.branchTips.set(`${slotA.slot}:feat/task-901`, 'sha-901');
  hWarm.runnerStates.set(runA.id, 'running');

  const prevA = await hWarm.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [runA.id] },
  });
  assert.equal(prevA.runs[0]?.eligibility.eligible, true);
  assert.equal(prevA.runs[0]?.resourceManifest.resources[0]?.releaseEffect, 'retain');
  assert.equal(prevA.runs[0]?.resourceManifest.resources[0]?.warmAffinityRetained, true);

  const execA = await hWarm.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: prevA.previewId,
    reviewedTargets: [{ runId: runA.id, generation: 1 }],
    operationId: 'park-warm-901',
  });
  assert.equal(execA.ok, true);
  assert.equal(hWarm.stopResourceCalls.length, 0, 'warm infra was NOT cold-stopped');
  assert.equal(hWarm.releaseCapabilityCalls[0]?.keepWarm, true);
  assert.equal(hWarm.resourceStatuses.get(`${slotA.slot}:dev-server`), 'running');

  // If warm TTL expires while parked, restore still boots cleanly instead of refusing!
  hWarm.resourceStatuses.set(`${slotA.slot}:dev-server`, 'stopped');
  const restoreA = await hWarm.service.restoreRun(runA.id);
  assert.equal(restoreA.ok, true, JSON.stringify(restoreA));
  assert.equal(hWarm.resourceStatuses.get(`${slotA.slot}:dev-server`), 'running');

  // Integration Case B: Elevated pressure -> sheds warm infra normally even when same-project work is queued!
  const slotB = makeSlot({ slot: 'laptop-1-slot-b', lifecycle: 'busy' });
  const hPressure = createPhase2Harness({
    slots: [slotB],
    includeWarmCapability: true,
    warmCapabilityKeepWarmMs: 300_000,
  });
  hPressure.queuedSameProject.value = true;
  hPressure.pressureState.value = makePressure('warn', 'yellow');

  const runB = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-902',
    slotId: slotB.slot,
    runner: 'claude',
  });
  updateRun(runB.id, {
    status: 'needs-decision',
    branch: 'feat/task-902',
    steps: [{ name: 'human-gate', status: 'running' }],
    engineState: { generation: 1 },
  });
  hPressure.slotOwners.set(slotB.slot, runB.id);
  hPressure.workspaces.set(slotB.slot, {
    branch: 'feat/task-902',
    headSha: 'sha-902',
    dirtyPaths: [],
  });
  hPressure.runnerStates.set(runB.id, 'running');

  const prevB = await hPressure.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [runB.id] },
  });
  assert.equal(prevB.runs[0]?.resourceManifest.resources[0]?.releaseEffect, 'stop');
  const execB = await hPressure.service.execute({
    machine: MACHINE,
    mode: 'release',
    previewId: prevB.previewId,
    reviewedTargets: [{ runId: runB.id, generation: 1 }],
    operationId: 'park-pressure-902',
  });
  assert.equal(execB.ok, true);
  assert.equal(hPressure.releaseCapabilityCalls[0]?.keepWarm, undefined);
  assert.equal(hPressure.resourceStatuses.get(`${slotB.slot}:dev-server`), 'stopped');

  // Integration Case C: No same-project queued work -> sheds normally!
  const slotC = makeSlot({ slot: 'laptop-1-slot-c', lifecycle: 'busy' });
  const hEmpty = createPhase2Harness({
    slots: [slotC],
    includeWarmCapability: true,
    warmCapabilityKeepWarmMs: 300_000,
  });
  hEmpty.queuedSameProject.value = false;
  hEmpty.pressureState.value = makePressure('ok', 'green');

  const runC = createTrackedRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: PROJECT,
    ticketOrPr: 'TASK-903',
    slotId: slotC.slot,
    runner: 'claude',
  });
  updateRun(runC.id, {
    status: 'needs-decision',
    branch: 'feat/task-903',
    steps: [{ name: 'human-gate', status: 'running' }],
    engineState: { generation: 1 },
  });
  hEmpty.slotOwners.set(slotC.slot, runC.id);
  hEmpty.workspaces.set(slotC.slot, {
    branch: 'feat/task-903',
    headSha: 'sha-903',
    dirtyPaths: [],
  });
  hEmpty.runnerStates.set(runC.id, 'running');

  const prevC = await hEmpty.service.preview({
    machine: MACHINE,
    mode: 'release',
    selector: { kind: 'include', runIds: [runC.id] },
  });
  assert.equal(prevC.runs[0]?.resourceManifest.resources[0]?.releaseEffect, 'stop');
});

// ─── Deliverable 4: Deferred Attestation-Requiring Gate Answers ───

test('Deferred attestation guard: fails closed when unauthorized, persists verified receipt when slot is busy, and replays cleanly on restore', async (t) => {
  t.after(() => {
    resetDispatchQueueForTests();
    cleanupTrackedRuns();
  });

  const approver: EvidenceAttestationApprover = {
    principalId: 'human-operator-1',
    displayName: 'Test Operator',
    personSessionId: 'person-session-1',
  };
  const findingsDigest = 'findings-digest-v1';

  const makeParkedGateRun = async (actionId: string) => {
    const root = await mkdtemp(path.join(tmpdir(), 'phase2-deferred-attest-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'artifacts'), { recursive: true });
    const taskFile = path.join(root, 'TASK.md');
    await writeFile(taskFile, '# Test\n');
    await writeFile(path.join(root, 'artifacts/pr-description.md'), 'Body');
    const prepared: ReadyGatePrPackage = JSON.parse(
      JSON.stringify(
        makeReadyGatePackage({
          reviewSnapshot: undefined,
          reviewPolicy: { minimumReviews: 0, requestedBy: 'dispatch' },
        }),
      ),
    );
    prepared.packageHash = computeReadyGatePackageHash(prepared);
    await writeFile(path.join(root, prepared.artifactPath), JSON.stringify(prepared));

    const run = createTrackedRun({
      flowType: 'fix-bug',
      mode: 'autonomous',
      project: PROJECT,
      ticketOrPr: 'BUG-404',
      ticketData: manualTicketData('Verify deferred attestation'),
      runner: 'claude',
    });
    const decisionId = `dec-${run.id}`;
    updateRun(run.id, {
      status: 'human-gating',
      taskFile,
      engineState: {
        generation: 2,
        publishGate: {
          packageId: prepared.id,
          packageHash: prepared.packageHash,
          publicationStatus: 'not_published',
        },
      },
      steps: [{ name: 'human-gate', status: 'running' }],
      park: {
        version: 1,
        operationId: 'op-attest-park',
        previewId: 'prev-attest-park',
        runId: run.id,
        generation: 2,
        machine: MACHINE,
        slotId: 'laptop-1-slot-1',
        mode: 'release',
        phase: 'parked',
        slotDisposition: 'freed',
        slotFreedAt: '2026-12-04T02:00:00.000Z',
        prePauseStatus: 'human-gating',
        prePauseCurrentStep: { index: 0, name: 'human-gate', status: 'running' },
        resourceManifest: {
          capturedAt: '2026-12-04T02:00:00.000Z',
          resources: [],
          capabilityLeases: [],
        },
        recoveryHandle: makeHandle(run.id, 'laptop-1-slot-1', 'claude'),
        errors: [],
        residuals: { runner: 'stopped', resources: [] },
        createdAt: '2026-12-04T02:00:00.000Z',
        updatedAt: '2026-12-04T02:00:00.000Z',
      },
      decisions: [
        {
          id: decisionId,
          type: 'engine_human_gate',
          title: 'Ready to publish',
          description: 'Verify package before publish',
          actions: [{ id: actionId, label: 'Approve', style: 'danger' }],
          createdAt: '2026-12-04T01:55:00.000Z',
          payload: {
            kind: 'ready',
            branch: prepared.branch,
            prNumber: null,
            repo: null,
            workerReport: 'done',
            diffStat: prepared.diffStat,
            prPackage: prepared,
            gateReadiness:
              actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION
                ? {
                    state: 'not-ready' as const,
                    identity: {
                      runId: run.id,
                      generation: 2,
                      packageHash: prepared.packageHash,
                    },
                    reasons: [
                      {
                        code: 'evidence-policy-unsatisfied',
                        prerequisite: 'evidence' as const,
                        evidencePolicy: 'criterion-binding' as const,
                        message: 'Criterion binding differs.',
                      },
                    ],
                  }
                : {
                    state: 'not-ready' as const,
                    identity: {
                      runId: run.id,
                      generation: 2,
                      packageHash: prepared.packageHash,
                    },
                    reasons: [
                      {
                        code: 'review-fix-required',
                        prerequisite: 'review' as const,
                        message: 'Review rounds spent: 1 issue open',
                        actionId: 'hold',
                        allowedReviewOverrides: [APPROVE_PUBLISH_UNRESOLVED_ACTION],
                      },
                    ],
                    findingsDigest,
                    findings: [
                      {
                        reviewId: 'review-1',
                        file: 'src/a.ts',
                        line: 10,
                        description: 'Minor finding',
                      },
                    ],
                  },
          } as never,
        },
      ],
    });
    await retainRunFixture(getRun(run.id)!, prepared);
    const readiness =
      actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION
        ? {
            state: 'not-ready' as const,
            identity: {
              runId: run.id,
              generation: 2,
              packageHash: prepared.packageHash,
            },
            reasons: [
              {
                code: 'evidence-policy-unsatisfied',
                prerequisite: 'evidence' as const,
                evidencePolicy: 'criterion-binding' as const,
                message: 'Criterion binding differs.',
              },
            ],
          }
        : {
            state: 'not-ready' as const,
            identity: {
              runId: run.id,
              generation: 2,
              packageHash: prepared.packageHash,
            },
            reasons: [
              {
                code: 'review-fix-required',
                prerequisite: 'review' as const,
                message: 'Review rounds spent: 1 issue open',
                actionId: 'hold',
                allowedReviewOverrides: [APPROVE_PUBLISH_UNRESOLVED_ACTION],
              },
            ],
            findingsDigest,
            findings: [
              {
                reviewId: 'review-1',
                file: 'src/a.ts',
                line: 10,
                description: 'Minor finding',
              },
            ],
          };
    const makeParams = (extra: {
      evidenceAttestationReason?: string;
      reason?: string;
      findingsDigest?: string;
    }) =>
      buildRunResolveDecisionParams({
        runId: run.id,
        decision: getRun(run.id)!.decisions[0]!,
        actionId,
        ...extra,
      });
    return {
      runId: run.id,
      decisionId,
      packageHash: prepared.packageHash,
      readiness,
      makeParams,
    };
  };

  // Case 1: Unauthorized caller fails closed BEFORE queuing any deferred restore!
  const unauthRun = await makeParkedGateRun(APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION);
  let enqueueCalled = false;
  await assert.rejects(
    runResolveDecision(
      unauthRun.makeParams({ evidenceAttestationReason: 'Verified locally on hardware' }),
      () => {},
      {
        restoreGatePark: async () => ({
          ok: false,
          runId: unauthRun.runId,
          slotId: 'laptop-1-slot-1',
          code: 'RESTORE_SLOT_TAKEN',
          reason: 'slot busy',
          record: getRun(unauthRun.runId)!.park!,
        }),
        enqueueDeferredRestore: async (req) => {
          enqueueCalled = true;
          return enqueueRestore(req);
        },
        // No authorizeEvidenceAttestation -> unauthorized!
      },
    ),
    /requires an authenticated human publish gate/,
  );
  assert.equal(enqueueCalled, false, 'unauthorized attestation must fail closed before enqueueing');

  // Case 2: Authorized APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION on busy slot -> captures receipt & replays cleanly!
  const attestedRun = await makeParkedGateRun(APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION);
  const attestedParams = attestedRun.makeParams({
    evidenceAttestationReason: 'Verified manually on test build',
  });
  let capturedPending: QueueItem['pendingDecisionResolution'] | undefined;
  const queuedResult = await runResolveDecision(attestedParams, () => {}, {
    authorizeEvidenceAttestation: () => approver,
    restoreGatePark: async () => ({
      ok: false,
      runId: attestedRun.runId,
      slotId: 'laptop-1-slot-1',
      code: 'RESTORE_SLOT_TAKEN',
      reason: 'slot busy',
      record: getRun(attestedRun.runId)!.park!,
    }),
    enqueueDeferredRestore: async (req) => {
      capturedPending = req.pendingDecisionResolution;
      return enqueueRestore(req);
    },
  });
  assert.equal(queuedResult.restoreQueued, true);
  assert.ok(capturedPending?.verifiedAttestationReceipt);
  assert.equal(capturedPending!.verifiedAttestationReceipt!.packageHash, attestedRun.packageHash);
  assert.deepEqual(capturedPending!.verifiedAttestationReceipt!.approver, approver);

  // Simulate restore completing (park settled) before replaying deferred decision!
  updateRun(attestedRun.runId, {
    park: {
      ...getRun(attestedRun.runId)!.park!,
      phase: 'restored',
      slotReboundAt: '2026-12-04T02:30:00.000Z',
      restoredAt: '2026-12-04T02:30:00.000Z',
    },
  });

  // Tampered packageHash on receipt must fail closed!
  await assert.rejects(
    runResolveDecision(attestedParams, () => {}, {
      deferredAttestationReceipt: {
        ...capturedPending!.verifiedAttestationReceipt!,
        packageHash: 'pkg-hash-tampered',
      },
      assertGatePrerequisites: async () => attestedRun.readiness as never,
      probePublicationBase: async () => null,
    }),
    /no longer matches the current publish gate package/,
  );

  // Genuine replay with verifiedAttestationReceipt (NO live authorizeEvidenceAttestation) succeeds!
  const replayed = await runResolveDecision(attestedParams, () => {}, {
    deferredAttestationReceipt: capturedPending!.verifiedAttestationReceipt,
    assertGatePrerequisites: async () => attestedRun.readiness as never,
    probePublicationBase: async () => null,
  });
  const resolvedDecision = replayed.run.decisions.find((d) => d.id === attestedRun.decisionId)!;
  assert.equal(resolvedDecision.resolvedAction, APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION);
  assert.deepEqual(resolvedDecision.evidenceAttestation?.approver, approver);
  assert.equal(resolvedDecision.evidenceAttestation?.reason, 'Verified manually on test build');

  // Case 3: Authorized APPROVE_PUBLISH_UNRESOLVED_ACTION captures publicationPrincipal + replays cleanly!
  const unresolvedRun = await makeParkedGateRun(APPROVE_PUBLISH_UNRESOLVED_ACTION);
  const unresolvedParams = unresolvedRun.makeParams({
    reason: 'Accepting minor lint finding for follow-up',
    findingsDigest,
  });
  let capturedUnresolvedPending: QueueItem['pendingDecisionResolution'] | undefined;
  const principal = {
    id: 'human-operator-1',
    subject: { type: 'human' as const, displayName: 'Test Operator' },
    role: 'admin' as const,
  };
  await runWithSessionOriginator(principal as never, async () => {
    const res = await runResolveDecision(unresolvedParams, () => {}, {
      authorizeEvidenceAttestation: () => approver,
      restoreGatePark: async () => ({
        ok: false,
        runId: unresolvedRun.runId,
        slotId: 'laptop-1-slot-1',
        code: 'RESTORE_SLOT_TAKEN',
        reason: 'slot busy',
        record: getRun(unresolvedRun.runId)!.park!,
      }),
      enqueueDeferredRestore: async (req) => {
        capturedUnresolvedPending = req.pendingDecisionResolution;
        return enqueueRestore(req);
      },
    });
    assert.equal(res.restoreQueued, true);
  });
  assert.equal(
    capturedUnresolvedPending?.verifiedAttestationReceipt?.publicationPrincipal?.id,
    'human-operator-1',
  );

  // Settle park and replay WITHOUT authenticated principal ALS or live authorizeEvidenceAttestation!
  updateRun(unresolvedRun.runId, {
    park: {
      ...getRun(unresolvedRun.runId)!.park!,
      phase: 'restored',
      slotReboundAt: '2026-12-04T02:35:00.000Z',
      restoredAt: '2026-12-04T02:35:00.000Z',
    },
  });
  const replayedUnresolved = await runResolveDecision(unresolvedParams, () => {}, {
    deferredAttestationReceipt: capturedUnresolvedPending!.verifiedAttestationReceipt,
    assertGatePrerequisites: async () => unresolvedRun.readiness as never,
    probePublicationBase: async () => null,
  });
  const resolvedUnresolved = replayedUnresolved.run.decisions.find(
    (d) => d.id === unresolvedRun.decisionId,
  )!;
  assert.equal(resolvedUnresolved.resolvedAction, APPROVE_PUBLISH_UNRESOLVED_ACTION);
  assert.equal(resolvedUnresolved.publicationApproval?.principalId, 'human-operator-1');
  assert.deepEqual(resolvedUnresolved.publicationApproval?.approver, approver);
});
