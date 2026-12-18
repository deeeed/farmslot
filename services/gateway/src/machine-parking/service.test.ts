import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isGateParkInFlightOrFreed,
  isSlotFreedByPark,
  type MachineParkRecord,
  machineParkRestoreComplete,
  type MachinePauseNativeRecoveryHandle,
  type MachinePauseRecoveryHandle,
  type MachinePauseTerminalRecoveryHandle,
  needsGateParkRestore,
  type Run,
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityStatusResult,
  type SlotResource,
} from '@farmslot/protocol';

import {
  activeResourceLifecycleCaptures,
  reportSlotResourceLifecycle,
  runWithResourceLifecycleContext,
} from '../core/resource-lifecycle-log.js';
import { parkPreservedSlotIds } from '../methods/dispatch/slot-scoring.js';
import {
  gateParkRestorePlan,
  gateParkResumeAcknowledgement,
} from '../methods/run/lifecycle-control.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { withMachineRunTransition } from '../run-lifecycle/transition-coordinator.js';
import type { SessionPortability } from '../runners/registry.js';
import type { RunnerParkHostPlan } from '../runners/session-lifecycle.js';
import { RunnerLivenessProbeTimeoutError } from '../runners/session-process.js';

import { assertValidJournal, type MachineParkingIntentJournal } from './journal.js';
import {
  type MachineParkingDependencies,
  MachineParkingService,
  type ParkWorkspaceInspection,
  type RunnerReloadInspection,
} from './service.js';

function recoveryHandle(runId: string, slotId: string): MachinePauseTerminalRecoveryHandle {
  return {
    version: 1,
    runnerId: 'claude',
    contextId: 'primary',
    sessionId: `session-${runId}`,
    sessionPath: `/sessions/${runId}.jsonl`,
    target: {
      session: slotId,
      window: 'worker',
      paneId: `%${runId.replace(/\D/g, '') || '1'}`,
      target: `${slotId}:worker`,
    },
    model: 'sonnet',
    capturedAt: '2026-08-21T00:00:00.000Z',
  };
}

function terminalHandle(
  handle: MachinePauseRecoveryHandle | null | undefined,
): MachinePauseTerminalRecoveryHandle {
  assert.equal(handle?.version, 1);
  return handle as MachinePauseTerminalRecoveryHandle;
}

function runningResource(id = 'browser-cdp'): SlotResource {
  return {
    id,
    definition: {
      type: 'browser',
      label: id,
      streamable: true,
      controllable: true,
      hooks: { health: 'health', shutdown: 'stop', boot: 'start' },
    },
    status: 'running',
  };
}

function capabilityStatusFor(
  runId: string,
  options: { foreignRunId?: string; leaseState?: 'acquired' | 'released' } = {},
): RuntimeCapabilityStatusResult {
  const lease = (ownerRunId: string, id: string) => ({
    id,
    slotId: 'slot-a',
    project: 'test',
    capabilityId: 'browser-cdp',
    owner: { runId: ownerRunId },
    state: options.leaseState ?? ('acquired' as const),
    referenceCount: 1,
    parameters: {},
    provenance: { project: 'test', providerId: 'browser-cdp', version: '1', digest: 'x' },
    health: { state: 'healthy' as const },
    dependencyLeaseIds: [],
    updatedAt: '2026-08-21T00:00:00.000Z',
  });
  return {
    slotId: 'slot-a',
    project: 'test',
    catalog: [
      {
        id: 'browser-cdp',
        project: 'test',
        label: 'Browser',
        description: 'Browser',
        version: '1',
        sharePolicy: 'exclusive',
        actions: {
          acquire: { kind: 'resource', resourceId: 'browser-cdp', action: 'boot' },
          health: { kind: 'resource', resourceId: 'browser-cdp', action: 'health' },
          release: { kind: 'resource', resourceId: 'browser-cdp', action: 'shutdown' },
        },
        cost: { class: 'high', resources: [] },
        releaseEffects: [],
        provenance: { project: 'test', providerId: 'browser-cdp', version: '1', digest: 'x' },
        availability: { state: 'available' },
      },
    ],
    leases: [
      lease(runId, 'lease-browser'),
      ...(options.foreignRunId ? [lease(options.foreignRunId, 'lease-foreign')] : []),
    ],
    proofPlans: {
      [runId]: {
        version: 1,
        slotId: 'slot-a',
        ownerRunId: runId,
        createdAt: '2026-08-21T00:00:00.000Z',
        requirements: [{ capabilityId: 'browser-cdp', reason: 'visual proof', mode: 'visual' }],
      },
    },
    events: [],
  };
}

function activeRun(
  id: string,
  slotId: string,
  status: 'monitoring' | 'ci-watching' = 'monitoring',
) {
  return makeRun({
    id,
    familyId: `family-${id}`,
    status,
    slotId,
    steps: [{ name: status === 'monitoring' ? 'monitor' : 'ci-watch', status: 'running' }],
    metrics: {
      nudgeCount: 0,
      model: 'sonnet',
      runner: 'claude',
      runnerSessionId: `session-${id}`,
      runnerSessionPath: `/sessions/${id}.jsonl`,
    },
    engineState: { generation: 3 },
  });
}

function parkedRecord(runId: string, slotId: string): MachineParkRecord {
  return {
    version: 1,
    operationId: `park-${runId}`,
    previewId: `preview-${runId}`,
    runId,
    generation: 3,
    machine: 'machine-a',
    slotId,
    mode: 'orchestration',
    phase: 'parked',
    prePauseStatus: 'monitoring',
    prePauseCurrentStep: { index: 0, name: 'monitor', status: 'running' },
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
    recoveryHandle: null,
    errors: [],
    residuals: { runner: 'running', resources: [] },
    createdAt: '2026-08-21T00:00:00.000Z',
    updatedAt: '2026-08-21T00:00:00.000Z',
  };
}

interface Harness {
  service: MachineParkingService;
  runs: Map<string, Run>;
  calls: string[];
  deps: MachineParkingDependencies;
  /** Slot -> owning run id, mutated by freeSlotOwnership and read by loadFleet. */
  slotOwners: Map<string, string | null>;
  slotLifecycles: Map<string, string>;
  /** Slot -> `slot_epoch` as slotRow reports it (default 1). */
  slotEpochs: Map<string, number>;
  /** Per-run override for the declared runner graceful-stop + session-reload capability. */
  reloadSupport: Map<string, RunnerReloadInspection>;
  /** Observed runner liveness per run, as residual observation reads it. */
  runnerStates: Map<string, 'running' | 'stopped' | 'unknown'>;
  /** Slot -> working-tree branch identity, mutated by detachParkedWorkspace. */
  workspaces: Map<string, ParkWorkspaceInspection>;
  /** `slotId:branch` -> where the preserved branch ref points; absent means the recorded tip. */
  branchTips: Map<string, string | null>;
  /** Per-run (or `run:slot`) override for the read-only park host inspection. */
  parkHosts: Map<string, RunnerParkHostPlan>;
  /**
   * Per-run (or `run:slot`) override for the MUTATING re-host, kept separate
   * from the inspection so a test can fail the restore AFTER the slot claim —
   * failing the inspection instead makes the record ineligible at preview and
   * never reaches the claim at all.
   */
  rehostPlans: Map<string, RunnerParkHostPlan>;
  /** Durable free-slot journals the harness wrote, keyed machine:operationId. */
  freeSlotJournals: Set<string>;
  /** Durable restore-slot journals the harness wrote, keyed machine:operationId:runId. */
  restoreSlotJournals: Set<string>;
  /**
   * Free slots on the machine that no run occupies — the re-home candidates.
   * Run-derived rows are always `busy`, so without these `findBestSlot` has
   * nothing to score and every re-home test would pass for the wrong reason.
   */
  spareSlots: Map<
    string,
    {
      project: string;
      resources: Record<string, unknown>;
      branch?: string;
      headSha?: string;
      linkedWorktree?: boolean;
    }
  >;
  /** Runner id -> declared session portability; anything unset fails closed. */
  sessionPortability: Map<string, SessionPortability>;
  /** Slot ids whose tmux session cannot be resolved, so a re-home must refuse. */
  unresolvableSessions: Set<string>;
  /** Machines refusing dispatch under sustained pressure; a re-home must respect it. */
  pressureRejectedMachines: Set<string>;
  /** Fails the durable run-slot write, to open the window between the two writes. */
  failRunSlotPersist: { value: boolean };
  /** Slots whose ownership claim fails even though the row reads free. */
  failClaims: Set<string>;
  /** Slots whose branch checkout fails, so a restore stops after the rebind. */
  failReattach: Set<string>;
}

function harness(initialRuns: Run[]): Harness {
  const runs = new Map(initialRuns.map((run) => [run.id, structuredClone(run)]));
  const runnerStates = new Map<string, 'running' | 'stopped' | 'unknown'>(
    initialRuns.map((run) => [run.id, 'running']),
  );
  const calls: string[] = [];
  const slotOwners = new Map<string, string | null>(
    initialRuns.filter((run) => run.slotId).map((run) => [run.slotId!, run.id]),
  );
  const reloadSupport = new Map<string, RunnerReloadInspection>();
  const workspaces = new Map<string, ParkWorkspaceInspection>(
    initialRuns
      .filter((run) => run.slotId)
      .map((run) => [
        run.slotId!,
        { branch: `work/${run.id}`, headSha: `sha-${run.id}`, dirtyPaths: [] },
      ]),
  );
  const slotLifecycles = new Map<string, string>();
  const slotEpochs = new Map<string, number>();
  const branchTips = new Map<string, string | null>();
  const parkHosts = new Map<string, RunnerParkHostPlan>();
  const rehostPlans = new Map<string, RunnerParkHostPlan>();
  const freeSlotJournals = new Set<string>();
  const restoreSlotJournals = new Set<string>();
  const spareSlots = new Map<
    string,
    {
      project: string;
      resources: Record<string, unknown>;
      branch?: string;
      headSha?: string;
      linkedWorktree?: boolean;
    }
  >();
  const sessionPortability = new Map<string, SessionPortability>();
  const unresolvableSessions = new Set<string>();
  const pressureRejectedMachines = new Set<string>();
  const failRunSlotPersist = { value: false };
  const failClaims = new Set<string>();
  const failReattach = new Set<string>();
  /** Run slot as it stands on DISK, so a failed durable write can be replayed. */
  const persistedRunSlots = new Map<string, string | null>();
  const journals = new Map<string, MachineParkingIntentJournal>();
  let tick = 0;
  const status: RuntimeCapabilityStatusResult = {
    slotId: 'unused',
    project: 'test',
    catalog: [],
    leases: [],
    proofPlans: {},
    events: [],
  };
  const deps: MachineParkingDependencies = {
    now: () => `2026-08-21T00:00:${String(tick++).padStart(2, '0')}.000Z`,
    operationId: () => `operation-${tick}`,
    allRuns: () => [...runs.values()],
    getRun: (runId) => runs.get(runId),
    loadFleet: async () =>
      ({
        checkedAt: '2026-08-21T00:00:00.000Z',
        machines: [{ machine: 'machine-a', online: true }],
        slots: [
          ...[...runs.values()]
            .filter((run) => run.slotId)
            .map((run) => ({
              slot: run.slotId!,
              machine: 'machine-a',
              project: run.project,
              lifecycle: 'busy',
              phase: 'working',
              enabled: true,
              currentRunId: slotOwners.get(run.slotId!) ?? null,
            })),
          ...[...spareSlots].map(([slot, spare]) => ({
            slot,
            machine: 'machine-a',
            project: spare.project,
            lifecycle: 'ready',
            phase: 'idle',
            agent: 'idle',
            enabled: true,
            currentRunId: slotOwners.get(slot) ?? null,
            branch: spare.branch ?? 'main',
            ...(spare.headSha ? { headSha: spare.headSha } : {}),
            linkedWorktree: spare.linkedWorktree ?? false,
            resources: spare.resources,
            health: { cdp: '', device: 'device:OK', fixtures: 'OK' },
          })),
        ],
      }) as never,
    updatePark: (runId, park) => {
      const run = runs.get(runId)!;
      run.park = park ? structuredClone(park) : null;
      return run;
    },
    setRunSlot: (runId, slotId) => {
      const run = runs.get(runId)!;
      calls.push(`set-run-slot:${runId}:${slotId}`);
      // What the last durable write left on disk, so a persist that throws can
      // be replayed as the restart it stands for: the in-memory move is lost
      // and the record's own move — already durable — is not.
      if (!persistedRunSlots.has(runId)) persistedRunSlots.set(runId, run.slotId);
      run.slotId = slotId;
      return run;
    },
    // Fails closed exactly like the registry reader: a runner nothing declared
    // is `workspace`, so a test that forgets to declare portability gets the
    // refusal rather than an accidental re-home.
    sessionPortability: (runnerId) => sessionPortability.get(runnerId) ?? 'workspace',
    projectConfigs: async () => ({}),
    resolveSlotSession: async (slotId) => {
      if (unresolvableSessions.has(slotId)) throw new Error(`no tmux session for ${slotId}`);
      return `session-${slotId}`;
    },
    pressureRejectedMachines: async (machines) =>
      new Set(machines.filter((machine) => pressureRejectedMachines.has(machine))),
    persistRun: async (run, reason) => {
      calls.push(`persist:${run.id}:${reason}`);
      // The crash window the re-home's two durable writes leave open: the
      // record has moved and this is the write that has not landed yet.
      if (failRunSlotPersist.value && reason === 'machine-park-restore-rehome') {
        // The restart: the in-memory move never reached disk, so the run comes
        // back naming the slot it was on while the record stays where its own
        // durable write already put it.
        run.slotId = persistedRunSlots.get(run.id) ?? run.slotId;
        throw new Error('durable run write failed mid-re-home');
      }
      persistedRunSlots.set(run.id, run.slotId);
    },
    writeIntentJournal: async (kind, records, scopeId) => {
      calls.push(`journal-write:${records[0]!.operationId}`);
      if (kind === 'free-slot') calls.push(`free-journal-write:${records[0]!.operationId}`);
      if (kind === 'free-slot') {
        freeSlotJournals.add(`${records[0]!.machine}:${records[0]!.operationId}:${scopeId ?? ''}`);
      }
      if (kind === 'restore-slot') {
        calls.push(`restore-journal-write:${records[0]!.operationId}`);
        restoreSlotJournals.add(
          `${records[0]!.machine}:${records[0]!.operationId}:${scopeId ?? ''}`,
        );
      }
      const first = records[0]!;
      const journal: MachineParkingIntentJournal = {
        version: 1,
        kind,
        machine: first.machine,
        operationId: first.operationId,
        ...(scopeId ? { scopeId } : {}),
        records: structuredClone(records),
      };
      // The REAL validator, not a permissive double. An in-memory Map that
      // accepts anything lets the writer and the on-disk validator disagree and
      // still pass every unit test — which is exactly how a required
      // `detachedAt` shipped and quarantined every journal on reload.
      assertValidJournal(journal);
      journals.set(`${first.machine}:${kind}:${first.operationId}:${scopeId ?? ''}`, journal);
    },
    deleteIntentJournal: async (machine, kind, operationId, scopeId) => {
      calls.push(`journal-delete:${operationId}`);
      if (kind === 'free-slot') calls.push(`free-journal-delete:${operationId}`);
      if (kind === 'free-slot') {
        freeSlotJournals.delete(`${machine}:${operationId}:${scopeId ?? ''}`);
      }
      if (kind === 'restore-slot') {
        calls.push(`restore-journal-delete:${operationId}`);
        restoreSlotJournals.delete(`${machine}:${operationId}:${scopeId ?? ''}`);
      }
      journals.delete(`${machine}:${kind}:${operationId}:${scopeId ?? ''}`);
    },
    loadIntentJournals: async () =>
      [...journals.values()].map((journal) => structuredClone(journal)),
    emit: async (event) => {
      calls.push(`emit:${event}`);
    },
    pressure: async () => undefined,
    observeResources: async (slotId) => {
      calls.push(`observe:${slotId}`);
      const run = [...runs.values()].find((candidate) => candidate.slotId === slotId);
      const phase = run?.park?.resourceManifest.resources[0]?.phase;
      return phase === 'stopped'
        ? [{ ...runningResource(), status: 'stopped' }]
        : [runningResource()];
    },
    capabilityStatus: async () => structuredClone(status),
    releaseCapability: async () => ({
      ok: true,
      released: [],
      retained: [],
      effects: [],
      failures: [],
    }),
    acquireCapability: async (params) => {
      calls.push(`acquire-capability:${params.ownerRunId}:${params.capabilityId}`);
      return {
        ok: true,
        idempotent: false,
        dependencyLeases: [],
        lease: {
          id: `restored-${params.capabilityId}`,
          slotId: params.slotId,
          project: 'test',
          capabilityId: params.capabilityId,
          owner: { runId: params.ownerRunId },
          state: 'acquired',
          referenceCount: 1,
          parameters: params.parameters ?? {},
          provenance: {
            project: 'test',
            providerId: params.capabilityId,
            version: '1',
            digest: 'x',
          },
          health: { state: 'healthy' },
          dependencyLeaseIds: [],
          updatedAt: '2026-08-21T00:00:00.000Z',
        },
      };
    },
    inspectParkWorkspace: async (run) => {
      calls.push(`inspect-workspace:${run.id}`);
      const workspace = workspaces.get(run.slotId!);
      if (!workspace) throw new Error(`no workspace fixture for slot ${run.slotId}`);
      return structuredClone(workspace);
    },
    detachParkedWorkspace: async (run, expected) => {
      calls.push(`detach-workspace:${run.slotId}:${expected.branch}`);
      const workspace = workspaces.get(run.slotId!);
      if (!workspace) throw new Error(`no workspace fixture for slot ${run.slotId}`);
      if (workspace.branch !== null && workspace.branch !== expected.branch) {
        throw new Error(`workspace moved to ${workspace.branch}`);
      }
      if (workspace.dirtyPaths.length > 0) throw new Error('workspace became dirty');
      workspaces.set(run.slotId!, { ...workspace, branch: null });
    },
    slotRow: async (slotId) => ({
      slot: slotId,
      slot_epoch: slotEpochs.get(slotId) ?? 1,
      current_run_id: slotOwners.get(slotId) ?? null,
      lifecycle: slotLifecycles.get(slotId) ?? (slotOwners.get(slotId) ? 'busy' : 'ready'),
    }),
    reattachParkedWorkspace: async (run, workspace) => {
      calls.push(`reattach-workspace:${run.slotId}:${workspace.branch}`);
      if (failReattach.has(run.slotId!)) {
        throw new Error(`checkout refused in ${run.slotId}`);
      }
      const current = workspaces.get(run.slotId!);
      if (!current) throw new Error(`no workspace fixture for slot ${run.slotId}`);
      workspaces.set(run.slotId!, { ...current, branch: workspace.branch });
    },
    inspectRunnerReload: async (run) => {
      calls.push(`inspect-reload:${run.id}`);
      return (
        reloadSupport.get(run.id) ?? {
          runnerId: run.metrics.runner ?? 'unknown',
          supported: true,
        }
      );
    },
    freeSlotOwnership: async ({ slotId, runId }) => {
      calls.push(`free-slot:${slotId}:${runId}`);
      if (slotOwners.get(slotId) !== runId) return false;
      slotOwners.set(slotId, null);
      slotLifecycles.set(slotId, 'ready');
      return true;
    },
    claimSlotOwnership: async (run, slotId) => {
      calls.push(`claim-slot:${slotId}:${run.id}`);
      if (failClaims.has(slotId)) return false;
      const owner = slotOwners.get(slotId);
      if (owner && owner !== run.id) return false;
      slotOwners.set(slotId, run.id);
      slotLifecycles.set(slotId, 'busy');
      return true;
    },
    preservedBranchTip: async (run, workspace) => {
      calls.push(`branch-tip:${run.slotId}:${workspace.branch}`);
      const key = `${run.slotId}:${workspace.branch}`;
      return branchTips.has(key) ? branchTips.get(key)! : workspace.headSha;
    },
    inspectParkHost: async (run, handle, ownership) => {
      calls.push(
        `inspect-park-host:${run.id}:${run.slotId}:${handle.version === 1 ? handle.target.session : handle.nativeSessionId}:${ownership?.ownedPaneIds.join(',') ?? 'no-ownership'}`,
      );
      // Slot-scoped fixture first, so a test can refuse ONE candidate without
      // refusing the run's host everywhere and proving nothing about which slot
      // the check was asked about.
      return (
        parkHosts.get(`${run.id}:${run.slotId}`) ??
        parkHosts.get(run.id) ?? { ok: true, disposition: 'exact', recoveryHandle: handle }
      );
    },
    rehostParkTarget: async (run, handle, ownership) => {
      calls.push(
        `rehost-park-target:${run.id}:${ownership?.ownedPaneIds.join(',') ?? 'no-ownership'}`,
      );
      return (
        rehostPlans.get(`${run.id}:${run.slotId}`) ??
        rehostPlans.get(run.id) ??
        parkHosts.get(run.id) ?? { ok: true, disposition: 'exact', recoveryHandle: handle }
      );
    },
    rebindAgentContextTarget: async (run, handle) => {
      calls.push(
        `rebind-context:${run.id}:${handle.version === 1 ? handle.target.paneId : 'native'}`,
      );
    },
    recordParkRestoredPosture: async (runId) => {
      calls.push(`posture-restored:${runId}`);
      const run = runs.get(runId);
      if (run?.resourcePosture?.posture === 'parked') {
        run.resourcePosture = {
          ...run.resourcePosture,
          posture: 'operator-wait',
          workerRetained: true,
        };
      }
    },
    resolveRecoveryHandle: async (run) => recoveryHandle(run.id, run.slotId!),
    inspectRecoveryHandle: async () => {},
    pauseRun: async (runId, emit) => {
      calls.push(`pause:${runId}`);
      const run = runs.get(runId)!;
      // Mirrors runPauseTransitionLocked's gate-park branch: a park that frees
      // the slot leaves the run at its gate so the decision stays answerable.
      if (!gateParkRestorePlan(run)) {
        run.status = 'paused';
      }
      emit('run.updated', { runId });
    },
    resumeRun: async (runId, emit) => {
      calls.push(`resume:${runId}`);
      const run = runs.get(runId)!;
      // The REAL gate-park decision, not a re-implementation. A double that
      // decided this for itself is exactly how the resume side kept demanding
      // `paused` after restore had been taught to admit a gate park.
      const gateParkHold = gateParkResumeAcknowledgement(run, () => '2026-08-21T00:00:31.000Z');
      if (gateParkHold) {
        emit('run.updated', { runId });
        return gateParkHold;
      }
      // Same for the replay shape: the plan comes from production, only the
      // re-arming is stubbed. A double that decided when to replay would drift
      // from the transition it stands in for.
      const plan = gateParkRestorePlan(run);
      if (plan?.kind === 'replay') {
        calls.push(`replay-gate:${runId}:${plan.stepName}`);
        const previousGeneration = run.engineState?.generation ?? 0;
        const generation = previousGeneration + 1;
        run.engineState = { ...run.engineState, generation };
        const step = run.steps.find((candidate) => candidate.name === plan.stepName);
        if (step) step.status = 'running';
        emit('run.updated', { runId });
        return {
          run,
          previousGeneration,
          generation,
          stepName: plan.stepName,
          status: run.status,
          acknowledgedAt: '2026-08-21T00:00:31.000Z',
          gateParkReplayed: true as const,
        };
      }
      // The ordinary path still refuses a run that is not paused, matching
      // `runResumeTransitionLocked`.
      if (run.status !== 'paused') {
        throw new Error(`Run ${runId} is not paused (status=${run.status})`);
      }
      const previousGeneration = run.engineState?.generation ?? 0;
      run.status = run.park!.prePauseStatus;
      run.engineState = {
        ...run.engineState,
        generation: (run.engineState?.generation ?? 0) + 1,
      };
      emit('run.updated', { runId });
      return {
        run,
        previousGeneration,
        generation: run.engineState.generation!,
        stepName: run.park!.prePauseCurrentStep!.name,
        status: run.status,
        acknowledgedAt: '2026-08-21T00:00:31.000Z',
      };
    },
    stopRunner: async (run) => {
      calls.push(`stop-runner:${run.id}`);
      runnerStates.set(run.id, 'stopped');
    },
    reloadRunner: async (run, _handle, prompt) => {
      calls.push(`reload-runner:${run.id}`);
      calls.push(`reload-prompt:${prompt}`);
      runnerStates.set(run.id, 'running');
      return {
        sessionId: `session-${run.id}`,
        live: true,
        acknowledgement: {
          kind: 'structured',
          source: 'test-hook',
          reason: 'prompt digest accepted',
          turnToken: `turn-${run.id}`,
        },
        acceptedAt: '2026-08-21T00:00:30.000Z',
      };
    },
    runnerRunning: async (run) => runnerStates.get(run.id) ?? 'unknown',
    // These stand in for executeResourceControl, which is the one place a
    // resource hook runs in production and the place that reports what it ran.
    // The stubs report too, so the tests exercise the same path the Gateway
    // does rather than a shortcut around it.
    stopResource: async (slotId, resourceId) => {
      calls.push(`stop-resource:${slotId}:${resourceId}`);
      return { ok: true };
    },
    startResource: async (slotId, resourceId) => {
      calls.push(`start-resource:${slotId}:${resourceId}`);
      return { ok: true };
    },
  };
  // In production both of these ARE executeResourceControl, which reports what
  // it ran. Wrapping on assignment rather than inside each stub means a test
  // that swaps one in gets the same behaviour without having to remember, so
  // "the harness reports like production" holds for overrides too.
  // In production both of these ARE executeResourceControl, which reports what
  // it ran. Reporting at the boundary the service sees, rather than wrapping
  // whatever a test assigns, means an override that delegates to the previous
  // stub still produces exactly one effect however deep the delegation goes.
  const reportingDeps = new Proxy(deps, {
    get(target, property, receiver) {
      if (property !== 'startResource' && property !== 'stopResource') {
        return Reflect.get(target, property, receiver);
      }
      const action = property === 'startResource' ? ('boot' as const) : ('shutdown' as const);
      const impl = target[property];
      return async (slotId: string, resourceId: string) => {
        const result = await impl(slotId, resourceId);
        reportSlotResourceLifecycle({
          slotId,
          resourceId,
          action,
          ok: result.ok,
          ...(result.detail ? { detail: result.detail } : {}),
        });
        return result;
      };
    },
  });
  return {
    service: new MachineParkingService(reportingDeps),
    runs,
    calls,
    deps,
    slotOwners,
    slotLifecycles,
    slotEpochs,
    reloadSupport,
    runnerStates,
    workspaces,
    branchTips,
    parkHosts,
    rehostPlans,
    freeSlotJournals,
    restoreSlotJournals,
    spareSlots,
    sessionPortability,
    unresolvableSessions,
    pressureRejectedMachines,
    failRunSlotPersist,
    failClaims,
    failReattach,
  };
}

function mixedRestoreHarness(): Harness {
  const zero = activeRun('run-zero', 'slot-zero');
  zero.park = {
    ...parkedRecord(zero.id, 'slot-zero'),
    phase: 'partial',
    errors: [
      {
        phase: 'orchestration-pausing',
        action: 'run.pause',
        code: 'EFFECT_FAILED',
        message: 'pause failed before mutation',
        occurredAt: '2026-08-21T00:00:01.000Z',
        retryable: true,
      },
    ],
  };
  const effect = activeRun('run-effect', 'slot-effect');
  effect.status = 'paused';
  effect.park = {
    ...parkedRecord(effect.id, 'slot-effect'),
    mode: 'release',
    recoveryHandle: recoveryHandle(effect.id, 'slot-effect'),
    residuals: { runner: 'stopped', resources: [] },
  };
  const ctx = harness([zero, effect]);
  ctx.deps.runnerRunning = async (run) => (run.id === effect.id ? 'stopped' : 'running');
  return ctx;
}

test('preview returns backend-selected and backend-owned eligibility for every machine run', async () => {
  const good = activeRun('run-good', 'slot-good');
  const rejected = makeRun({
    ...activeRun('run-rejected', 'slot-rejected'),
    status: 'blocked',
  });
  const ctx = harness([good, rejected]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'include', runIds: ['run-good'] },
  });

  assert.equal(preview.runs.length, 2);
  assert.deepEqual(
    preview.runs.map((run) => [run.runId, run.selected, run.eligibility.code]),
    [
      ['run-good', true, 'ELIGIBLE_ORCHESTRATION_PAUSE'],
      ['run-rejected', false, 'STATUS_NOT_ELIGIBLE'],
    ],
  );
  assert.equal(preview.eligibleCount, 1);
  assert.equal(preview.rejectedCount, 0);
});

test('raw RPC modes and unknown status machines fail before state access or effects', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  await assert.rejects(
    () =>
      ctx.service.preview({
        machine: 'machine-a',
        mode: 'invalid' as never,
        selector: { kind: 'all' },
      }),
    /mode must be exactly/,
  );
  await assert.rejects(
    () =>
      ctx.service.execute({
        machine: 'machine-a',
        mode: 'invalid' as never,
        previewId: 'raw-preview',
        reviewedTargets: [],
      }),
    /mode must be exactly/,
  );
  await assert.rejects(() => ctx.service.status('machine-missing'), /Machine not found/);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('pause:')),
    false,
  );
});

test('status keeps durable records queryable after their machine leaves the fleet', async () => {
  const run = activeRun('run-a', 'slot-a');
  run.park = {
    ...parkedRecord(run.id, 'slot-a'),
    machine: 'removed-machine',
  };
  const ctx = harness([run]);
  const status = await ctx.service.status('removed-machine');
  assert.equal(status.records.length, 1);
  assert.equal(status.records[0]?.runId, 'run-a');
  await assert.rejects(() => ctx.service.status('typo-machine'), /Machine not found/);
});

test('release preview rejects a capability-backed resource with a foreign holder', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.capabilityStatus = async () =>
    capabilityStatusFor('run-a', { foreignRunId: 'run-foreign' });
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.deepEqual(preview.runs[0]?.eligibility, {
    eligible: false,
    code: 'CAPABILITY_FOREIGN_HOLDER',
    reason: "resource 'browser-cdp' is held by run-foreign/browser-cdp",
  });
  await assert.rejects(
    () =>
      ctx.service.execute({
        machine: 'machine-a',
        mode: 'release',
        previewId: preview.previewId,
        reviewedTargets: [{ runId: 'run-a', generation: 3 }],
      }),
    /batch rejected before mutation/,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-resource:')),
    false,
  );
});

test('release preview rejects capability-backed resources not leased by the selected run', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = capabilityStatusFor('run-a');
  status.leases = [];
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_RESOURCE_UNOWNED');
});

test('active unmapped slot-action capability fails closed during preview', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = capabilityStatusFor('run-a');
  status.catalog[0]!.actions = {
    acquire: { kind: 'slot-action', actionId: 'browser-start' },
    health: { kind: 'slot-action', actionId: 'browser-health' },
    release: { kind: 'slot-action', actionId: 'browser-stop' },
  };
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_SLOT_ACTION_UNMAPPED');
});

test('foreign active unmapped slot-action capability also fails closed', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = capabilityStatusFor('run-foreign');
  status.catalog[0]!.actions = {
    acquire: { kind: 'slot-action', actionId: 'browser-start' },
    health: { kind: 'slot-action', actionId: 'browser-health' },
    release: { kind: 'slot-action', actionId: 'browser-stop' },
  };
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_SLOT_ACTION_UNMAPPED');
});

test('mixed resource acquire and slot-action release fails closed for selected capability', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = capabilityStatusFor('run-a');
  status.catalog[0]!.actions.release = { kind: 'slot-action', actionId: 'browser-stop' };
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_SLOT_ACTION_UNMAPPED');
});

test('registry-retained capability never falls through to direct resource shutdown', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.capabilityStatus = async () => capabilityStatusFor('run-a');
  ctx.deps.releaseCapability = async () => ({
    ok: true,
    released: [],
    retained: capabilityStatusFor('run-a').leases,
    effects: [],
    failures: [],
  });
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retained-provider',
  });
  assert.equal(result.ok, false);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-resource:')),
    false,
  );
  assert.equal(
    ctx.runs
      .get('run-a')
      ?.park?.errors.some((error) => error.action === 'capability.release-retained'),
    true,
  );
});

test('foreign lease acquired after intent still cannot trigger direct capability resource shutdown', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  let status = capabilityStatusFor('run-a');
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  ctx.deps.releaseCapability = async () => {
    const own = capabilityStatusFor('run-a', { leaseState: 'released' }).leases[0]!;
    const foreign = capabilityStatusFor('run-foreign').leases[0]!;
    status = { ...status, leases: [own, { ...foreign, id: 'lease-foreign' }] };
    return { ok: true, released: [own], retained: [], effects: [], failures: [] };
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'foreign-after-intent',
  });
  assert.equal(result.ok, false);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-resource:')),
    false,
  );
});

test('empty include renders every pause and restore row unselected while execute fails closed', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const emptyPause = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'include', runIds: [] },
  });
  assert.equal(emptyPause.runs.length, 1);
  assert.equal(emptyPause.runs[0]?.selected, false);
  assert.equal(emptyPause.eligibleCount, 0);
  await assert.rejects(
    () =>
      ctx.service.execute({
        machine: 'machine-a',
        mode: 'orchestration',
        previewId: emptyPause.previewId,
        reviewedTargets: [],
        operationId: 'empty-pause',
      }),
    /selection resolved to no runs/,
  );

  const pause = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: pause.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'park-for-empty-restore',
  });
  const emptyRestore = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: [] },
  });
  assert.equal(emptyRestore.runs.length, 1);
  assert.equal(emptyRestore.runs[0]?.selected, false);
  await assert.rejects(
    () =>
      ctx.service.restore({
        machine: 'machine-a',
        selector: { kind: 'include', runIds: [] },
        execute: true,
        previewId: emptyRestore.previewId,
        reviewedTargets: [],
        operationId: 'empty-restore',
      }),
    /selection resolved to no runs/,
  );
});

test('exclude selection mutates only its exact complement and cannot widen reviewed targets', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a'), activeRun('run-b', 'slot-b')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'exclude', runIds: ['run-b'] },
  });
  assert.deepEqual(
    preview.runs.map((run) => [run.runId, run.selected]),
    [
      ['run-a', true],
      ['run-b', false],
    ],
  );
  await assert.rejects(
    () =>
      ctx.service.execute({
        machine: 'machine-a',
        mode: 'orchestration',
        previewId: preview.previewId,
        reviewedTargets: [
          { runId: 'run-a', generation: 3 },
          { runId: 'run-b', generation: 3 },
        ],
        operationId: 'exclude-widened',
      }),
    /refusing widening/,
  );
  assert.equal(ctx.runs.get('run-a')?.park, undefined);
  assert.equal(ctx.runs.get('run-b')?.park, undefined);

  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'exclude-exact',
  });
  assert.equal(result.ok, true);
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'parked');
  assert.equal(ctx.runs.get('run-b')?.park, undefined);
  assert.equal(ctx.calls.includes('pause:run-a'), true);
  assert.equal(ctx.calls.includes('pause:run-b'), false);
});

test('missing session path rejects the whole final preflight before writing any park record', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a'), activeRun('run-b', 'slot-b')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  ctx.deps.inspectRecoveryHandle = async (run) => {
    if (run.id === 'run-b') throw new Error('Persisted runner session path is unavailable');
  };

  await assert.rejects(
    () =>
      ctx.service.execute({
        machine: 'machine-a',
        mode: 'release',
        previewId: preview.previewId,
        reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
        operationId: 'atomic-preflight',
      }),
    /session path is unavailable/,
  );
  assert.equal(ctx.runs.get('run-a')!.park, undefined);
  assert.equal(ctx.runs.get('run-b')!.park, undefined);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('pause:')),
    false,
  );
});

test('intent persistence failure returns complete typed failures, applies zero effects, and repairs on restart', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a'), activeRun('run-b', 'slot-b')]);
  const persist = ctx.deps.persistRun;
  ctx.deps.persistRun = async (run, reason) => {
    if (run.id === 'run-b' && reason === 'machine-pause-intent') {
      throw new Error('disk write failed');
    }
    await persist(run, reason);
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  const params = {
    machine: 'machine-a',
    mode: 'orchestration' as const,
    previewId: preview.previewId,
    reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
    operationId: 'persist-failure',
  };
  const result = await ctx.service.execute(params);
  assert.equal(result.ok, false);
  assert.equal(result.records.length, 2);
  assert.equal(
    result.records.every((record) => record.phase === 'failed'),
    true,
  );
  assert.equal(
    result.records.every((record) =>
      record.errors.some((error) => error.code === 'INTENT_BATCH_NOT_DURABLE'),
    ),
    true,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('pause:')),
    false,
  );

  const retry = await ctx.service.execute(params);
  assert.equal(
    retry.records.every((record) => record.phase === 'failed'),
    true,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('pause:')),
    false,
  );

  await ctx.service.reconcile();
  assert.equal(ctx.runs.get('run-a')?.park, null);
  assert.equal(ctx.runs.get('run-b')?.park, null);
});

test('pause throw leaves durable partial evidence that restart clears as zero-effect', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.pauseRun = async () => {
    throw new Error('pause transition failed before status mutation');
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'pause-throw',
  });
  assert.equal(result.ok, false);
  assert.equal(ctx.runs.get('run-a')?.status, 'monitoring');
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'partial');
  await ctx.service.reconcile();
  assert.equal(ctx.runs.get('run-a')?.park, null);
});

test('restore settles zero-effect failure without lifecycle or resource effects and allows re-pause', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.pauseRun = async () => {
    throw new Error('pause failed before mutation');
  };
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'zero-effect-pause',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  assert.equal(restorePreview.runs[0]?.eligibility.code, 'ELIGIBLE_ZERO_EFFECT_REPAIR');
  const beforeEffects = ctx.calls.filter((call) =>
    /^(pause|resume|start-resource|stop-resource):/.test(call),
  ).length;
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'zero-effect-restore',
  });
  const afterEffects = ctx.calls.filter((call) =>
    /^(pause|resume|start-resource|stop-resource):/.test(call),
  ).length;
  assert.equal(restored.ok, true);
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'restored');
  assert.equal(beforeEffects, afterEffects);
  ctx.deps.pauseRun = async () => {};
  const rePause = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  assert.equal(rePause.runs[0]?.eligibility.eligible, true);
});

test('mixed restore stale session fails all selected preflight before zero-effect mutation', async () => {
  const ctx = mixedRestoreHarness();
  let inspections = 0;
  ctx.deps.inspectRecoveryHandle = async () => {
    inspections += 1;
    if (inspections >= 3) throw new Error('session disappeared at final preflight');
  };
  const preview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const zeroBefore = structuredClone(ctx.runs.get('run-zero')!.park);
  await assert.rejects(
    () =>
      ctx.service.restore({
        machine: 'machine-a',
        selector: { kind: 'all' },
        execute: true,
        previewId: preview.previewId,
        reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
        operationId: 'mixed-stale',
      }),
    /session disappeared/,
  );
  assert.deepEqual(ctx.runs.get('run-zero')?.park, zeroBefore);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('journal-write:mixed-stale')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('resume:')),
    false,
  );
});

test('mixed restore journal failure returns complete batch with zero mutations and effects', async () => {
  const ctx = mixedRestoreHarness();
  const preview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const before = new Map([...ctx.runs].map(([id, run]) => [id, structuredClone(run.park)]));
  ctx.deps.writeIntentJournal = async () => {
    throw new Error('restore journal unavailable');
  };
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
    operationId: 'mixed-journal-failure',
  });
  assert.equal(result.records.length, 2);
  assert.equal(
    result.records.every((record) => record.phase === 'failed'),
    true,
  );
  assert.deepEqual(ctx.runs.get('run-zero')?.park, before.get('run-zero'));
  assert.deepEqual(ctx.runs.get('run-effect')?.park, before.get('run-effect'));
  assert.equal(
    ctx.calls.some((call) => call.startsWith('resume:')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
  );
});

test('mixed restore success is one journaled idempotent batch', async () => {
  const ctx = mixedRestoreHarness();
  const preview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const params = {
    machine: 'machine-a',
    selector: { kind: 'all' } as const,
    execute: true as const,
    previewId: preview.previewId,
    reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
    operationId: 'mixed-success',
  };
  const first = await ctx.service.restore(params);
  const second = await ctx.service.restore(params);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.records.length, 2);
  assert.equal(
    first.records.every((record) => record.phase === 'restored'),
    true,
  );
  assert.equal(ctx.calls.filter((call) => call === 'journal-write:mixed-success').length, 1);
  assert.equal(ctx.calls.filter((call) => call === 'resume:run-effect').length, 1);
  assert.equal(ctx.calls.includes('resume:run-zero'), false);
});

test('mixed restore partial intent crash journal repairs complete batch deterministically', async () => {
  const ctx = mixedRestoreHarness();
  const preview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const persist = ctx.deps.persistRun;
  ctx.deps.persistRun = async (run, reason) => {
    if (run.id === 'run-effect' && reason === 'machine-restore-intent') {
      throw new Error('simulated crash during run intent write');
    }
    await persist(run, reason);
  };
  const params = {
    machine: 'machine-a',
    selector: { kind: 'all' } as const,
    execute: true as const,
    previewId: preview.previewId,
    reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
    operationId: 'mixed-crash',
  };
  const failed = await ctx.service.restore(params);
  assert.equal(failed.records.length, 2);
  assert.equal(
    failed.records.every((record) => record.phase === 'failed'),
    true,
  );
  const retry = await ctx.service.restore(params);
  assert.equal(
    retry.records.every((record) => record.phase === 'failed'),
    true,
  );
  await ctx.service.reconcile();
  assert.equal(ctx.runs.get('run-zero')?.park?.phase, 'restored');
  assert.equal(ctx.runs.get('run-zero')?.park?.operationId, 'mixed-crash');
  assert.equal(ctx.runs.get('run-effect')?.park?.phase, 'parked');
  const repairedPreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  assert.equal(repairedPreview.runs[0]?.eligibility.eligible, true);
});

test('startup settles durable zero-effect restore intent after crash before member settlement', async () => {
  const ctx = mixedRestoreHarness();
  const zero = ctx.runs.get('run-zero')!;
  const effect = ctx.runs.get('run-effect')!;
  zero.park = {
    ...zero.park!,
    operationId: 'post-intent-crash',
    previewId: 'post-intent-preview',
    restoreDisposition: 'zero-effect',
  };
  effect.park = {
    ...effect.park!,
    operationId: 'post-intent-crash',
    previewId: 'post-intent-preview',
    restoreDisposition: 'effectful',
    phase: 'resources-restoring',
  };

  await ctx.service.reconcile();
  assert.equal(zero.park?.phase, 'restored');
  assert.equal(zero.park?.operationId, 'post-intent-crash');
  assert.equal(zero.park?.previewId, 'post-intent-preview');
  assert.equal(zero.park?.generation, 3);
  assert.equal(effect.park?.phase, 'parked');

  const retry = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: 'post-intent-preview',
    reviewedTargets: [
      { runId: 'run-zero', generation: 3 },
      { runId: 'run-effect', generation: 3 },
    ],
    operationId: 'post-intent-crash',
  });
  assert.equal(retry.records.length, 2);
  await assert.rejects(
    () =>
      ctx.service.restore({
        machine: 'machine-a',
        selector: { kind: 'all' },
        execute: true,
        previewId: 'post-intent-preview',
        reviewedTargets: [{ runId: 'run-zero', generation: 3 }],
        operationId: 'post-intent-crash',
      }),
    /reviewedTargets do not exactly match/,
  );
});

test('atomic intent journal failure returns typed records without attaching partial intent', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a'), activeRun('run-b', 'slot-b')]);
  ctx.deps.writeIntentJournal = async () => {
    throw new Error('journal unavailable');
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
    operationId: 'journal-failure',
  });
  assert.equal(result.records.length, 2);
  assert.equal(
    result.records.every((record) => record.phase === 'failed'),
    true,
  );
  assert.equal(ctx.runs.get('run-a')?.park, undefined);
  assert.equal(ctx.runs.get('run-b')?.park, undefined);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('pause:')),
    false,
  );
});

test('ambiguous live runner target rejects final preflight with zero mutation', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  ctx.deps.inspectRecoveryHandle = async () => {
    throw new Error("Exact runner target ff-a:dev is ambiguous: found 2 live 'codex' processes");
  };

  await assert.rejects(
    () =>
      ctx.service.execute({
        machine: 'machine-a',
        mode: 'release',
        previewId: preview.previewId,
        reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
        operationId: 'ambiguous-runner-preflight',
      }),
    /ambiguous: found 2/,
  );
  assert.equal(ctx.runs.get('run-a')!.park, undefined);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('pause:') || call.startsWith('stop-runner:')),
    false,
  );
});

test('concurrent pause/status/restore reads share one bounded machine pressure snapshot', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  let pressureCalls = 0;
  ctx.deps.pressure = async () => {
    pressureCalls += 1;
    return undefined;
  };
  await Promise.all([
    ctx.service.preview({
      machine: 'machine-a',
      mode: 'orchestration',
      selector: { kind: 'all' },
    }),
    ctx.service.status('machine-a'),
    ctx.service.restore({ machine: 'machine-a', selector: { kind: 'all' } }),
  ]);
  assert.equal(pressureCalls, 1);
});

test('orchestration pause leaves runner and resources live and is operation-id idempotent', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  const params = {
    machine: 'machine-a',
    mode: 'orchestration' as const,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'pause-once',
  };
  const first = await ctx.service.execute(params);
  const second = await ctx.service.execute(params);

  assert.equal(first.ok, true);
  assert.equal(first.records[0]?.phase, 'parked');
  assert.equal(first.records[0]?.residuals.runner, 'running');
  assert.equal(second.records[0]?.phase, 'parked');
  assert.equal(ctx.calls.filter((call) => call === 'pause:run-a').length, 1);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-runner:')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-resource:')),
    false,
  );
});

test('advisory emit failure never relabels a successful pause or restore', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.emit = async () => {
    throw new Error('client disconnected');
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  const paused = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'emit-advisory-pause',
  });
  assert.equal(paused.ok, true);
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'emit-advisory-restore',
  });
  assert.equal(restored.ok, true);
});

test('successful parked cancel clears its durable park record only after cleanup settles', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'park-before-cancel',
  });

  assert.equal(await ctx.service.prepareRunCancel('run-a'), true);
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'cancelling');
  ctx.runs.get('run-a')!.status = 'cancelled';
  await ctx.service.finalizeRunCancel('run-a', [
    { name: 'runtime-capabilities', status: 'ok' },
    { name: 'slot-release', status: 'ok' },
  ]);
  assert.equal(ctx.runs.get('run-a')?.park, null);
  assert.equal(
    ctx.calls.some((call) => call.includes('machine-pause-cancel-cleared')),
    true,
  );
});

test('parked cancel retains residuals and errors when terminal cleanup is partial', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'park-before-partial-cancel',
  });

  await ctx.service.prepareRunCancel('run-a');
  ctx.runs.get('run-a')!.status = 'cancelled';
  await ctx.service.finalizeRunCancel('run-a', [
    { name: 'runtime-capabilities', status: 'failed', detail: 'lease cleanup failed' },
    { name: 'slot-release', status: 'failed', detail: 'worker still running' },
  ]);
  const park = ctx.runs.get('run-a')?.park;
  assert.equal(park?.phase, 'cancelled');
  assert.equal(park?.residuals.runner, 'running');
  assert.deepEqual(
    park?.errors.slice(-2).map((error) => [error.action, error.message]),
    [
      ['cancel.runtime-capabilities', 'lease cleanup failed'],
      ['cancel.slot-release', 'worker still running'],
    ],
  );
});

test('ci-watching orchestration pause and restore do not require current slot ownership', async () => {
  const ctx = harness([activeRun('run-ci', 'slot-ci', 'ci-watching')]);
  const loadFleet = ctx.deps.loadFleet;
  ctx.deps.loadFleet = async () => {
    const fleet = await loadFleet();
    return {
      ...fleet,
      slots: fleet.slots.map((slot) => ({ ...slot, currentRunId: null })),
    };
  };
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  assert.deepEqual(pausePreview.runs[0]?.eligibility, {
    eligible: true,
    code: 'ELIGIBLE_ORCHESTRATION_PAUSE',
    reason: 'The run is in an idempotent monitoring phase; worker and resources stay live.',
  });
  const paused = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-ci', generation: 3 }],
    operationId: 'pause-ci-no-owner',
  });
  assert.equal(paused.ok, true);

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  assert.equal(restorePreview.runs[0]?.eligibility.eligible, true);
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-ci', generation: 3 }],
    operationId: 'restore-ci-no-owner',
  });
  assert.equal(restored.ok, true);
  assert.equal(ctx.runs.get('run-ci')?.status, 'ci-watching');
  assert.equal(ctx.runs.get('run-ci')?.park?.restoredGeneration, 4);
});

test('a review-fix wait parks in orchestration mode only', async () => {
  const run = activeRun('run-fix', 'slot-fix');
  run.status = 'fixing';
  run.steps = [{ name: 'review', status: 'running' }];
  const ctx = harness([run]);
  const release = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.deepEqual(
    [release.runs[0]?.eligibility.code, release.runs[0]?.eligibility.reason],
    ['STATUS_NOT_ELIGIBLE', "a review-fix wait can only be parked in 'orchestration' mode"],
  );
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'ELIGIBLE_ORCHESTRATION_PAUSE');
  const paused = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-fix', generation: 3 }],
    operationId: 'pause-fix',
  });
  assert.equal(paused.ok, true);
  assert.equal(paused.records[0]?.prePauseStatus, 'fixing');
  assert.equal(paused.records[0]?.prePauseCurrentStep?.name, 'review');
});

test('release pause still requires exact current slot ownership', async () => {
  const ctx = harness([activeRun('run-ci', 'slot-ci', 'ci-watching')]);
  const loadFleet = ctx.deps.loadFleet;
  ctx.deps.loadFleet = async () => {
    const fleet = await loadFleet();
    return {
      ...fleet,
      slots: fleet.slots.map((slot) => ({ ...slot, currentRunId: null })),
    };
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.deepEqual(preview.runs[0]?.eligibility, {
    eligible: false,
    code: 'SLOT_OWNERSHIP_CHANGED',
    reason: "slot 'slot-ci' is owned by 'no run'",
  });
});

test('different reviewed batches on one machine execute through one promise tail', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a'), activeRun('run-b', 'slot-b')]);
  const previewA = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'include', runIds: ['run-a'] },
  });
  const previewB = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'include', runIds: ['run-b'] },
  });
  let enterFirst!: () => void;
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    enterFirst = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const originalPause = ctx.deps.pauseRun;
  ctx.deps.pauseRun = async (runId, emit) => {
    if (runId === 'run-a') {
      enterFirst();
      await firstGate;
    }
    await originalPause(runId, emit);
  };
  const executeA = ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: previewA.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'locked-a',
  });
  await firstEntered;
  const executeB = ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: previewB.previewId,
    reviewedTargets: [{ runId: 'run-b', generation: 3 }],
    operationId: 'locked-b',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.calls.includes('pause:run-b'), false);

  releaseFirst();
  const [resultA, resultB] = await Promise.all([executeA, executeB]);
  assert.equal(resultA.ok, true);
  assert.equal(resultB.ok, true);
  assert.equal(ctx.calls.indexOf('pause:run-a') < ctx.calls.indexOf('pause:run-b'), true);
});

test('external machine transition cannot enter while release effects hold the machine tail', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  let releaseStop!: () => void;
  let stopEntered!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    stopEntered = resolve;
  });
  ctx.deps.stopRunner = async () => {
    stopEntered();
    await stopGate;
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const executing = ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'hold-machine-tail',
  });
  await entered;
  let externalEntered = false;
  const external = withMachineRunTransition('machine-a', async () => {
    externalEntered = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(externalEntered, false);
  releaseStop();
  await executing;
  await external;
  assert.equal(externalEntered, true);
});

test('release pause continues other runs after a partial resource failure without rollback', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a'), activeRun('run-b', 'slot-b')]);
  ctx.deps.stopResource = async (slotId, resourceId) => {
    ctx.calls.push(`stop-resource:${slotId}:${resourceId}`);
    return slotId === 'slot-a' ? { ok: false, detail: 'busy' } : { ok: true };
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: preview.runs.map(({ runId, generation }) => ({ runId, generation })),
    operationId: 'partial-release',
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'partial');
  assert.equal(ctx.runs.get('run-a')!.park?.phase, 'partial');
  assert.equal(ctx.runs.get('run-b')!.park?.phase, 'parked');
  assert.equal(ctx.calls.includes('stop-runner:run-b'), true);
  assert.equal(ctx.calls.includes('stop-resource:slot-b:browser-cdp'), true);
});

test('restore preserves a live runner and held leases after failure before resource stop', async () => {
  const run = activeRun('run-a', 'slot-a');
  const ctx = harness([run]);
  ctx.deps.capabilityStatus = async () => ({
    slotId: 'slot-a',
    project: 'test',
    catalog: [
      {
        id: 'browser-cdp',
        project: 'test',
        label: 'Browser',
        description: 'Browser',
        version: '1',
        sharePolicy: 'exclusive',
        actions: {
          acquire: { kind: 'resource', resourceId: 'browser-cdp', action: 'boot' },
          health: { kind: 'resource', resourceId: 'browser-cdp', action: 'health' },
          release: { kind: 'resource', resourceId: 'browser-cdp', action: 'shutdown' },
        },
        cost: { class: 'high', resources: [] },
        releaseEffects: [],
        provenance: { project: 'test', providerId: 'browser-cdp', version: '1', digest: 'x' },
        availability: { state: 'available' },
      },
    ],
    leases: [
      {
        id: 'lease-browser',
        slotId: 'slot-a',
        project: 'test',
        capabilityId: 'browser-cdp',
        owner: { runId: 'run-a' },
        state: 'acquired',
        referenceCount: 1,
        parameters: {},
        provenance: { project: 'test', providerId: 'browser-cdp', version: '1', digest: 'x' },
        health: { state: 'healthy' },
        dependencyLeaseIds: [],
        updatedAt: '2026-08-21T00:00:00.000Z',
      },
    ],
    proofPlans: {
      'run-a': {
        version: 1,
        slotId: 'slot-a',
        ownerRunId: 'run-a',
        createdAt: '2026-08-21T00:00:00.000Z',
        requirements: [{ capabilityId: 'browser-cdp', reason: 'visual proof', mode: 'visual' }],
      },
    },
    events: [],
  });
  ctx.deps.stopRunner = async () => {
    throw new Error('graceful stop timed out');
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const paused = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'stop-failed',
  });
  assert.equal(paused.outcome, 'failed');
  assert.equal(ctx.runs.get('run-a')?.park?.resourceManifest.capabilityLeases[0]?.state, 'held');

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'restore-after-stop-failure',
  });
  assert.equal(restored.ok, true);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('acquire-capability:')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
  );
  assert.equal(ctx.calls.includes('reload-runner:run-a'), false);
  assert.equal(ctx.calls.includes('resume:run-a'), true);
});

test('partial live runner with a different exact session is rejected before resume', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.stopRunner = async () => {
    throw new Error('runner stayed live');
  };
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'partial-live',
  });
  ctx.deps.inspectRecoveryHandle = async (_run, _handle, expected) => {
    assert.equal(expected, 'stopped-or-live');
    throw new Error('live runner session id/path does not match recovery handle');
  };
  const preview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'RECOVERY_HANDLE_STALE');
  assert.equal(ctx.calls.includes('resume:run-a'), false);
});

test('partial resource restore boots only resources that actually stopped', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const states = new Map<string, SlotResource['status']>([
    ['browser-cdp', 'running'],
    ['dev-server', 'running'],
  ]);
  ctx.deps.observeResources = async () =>
    [...states].map(([id, status]) => ({ ...runningResource(id), status }));
  ctx.deps.stopResource = async (_slotId, resourceId) => {
    ctx.calls.push(`stop-resource:slot-a:${resourceId}`);
    if (resourceId === 'browser-cdp') return { ok: false, detail: 'busy' };
    states.set(resourceId, 'stopped');
    return { ok: true };
  };
  ctx.deps.startResource = async (_slotId, resourceId) => {
    ctx.calls.push(`start-resource:slot-a:${resourceId}`);
    states.set(resourceId, 'running');
    return { ok: true };
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'partial-resources',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'restore-partial-resources',
  });

  assert.equal(restored.ok, true);
  assert.equal(ctx.calls.includes('start-resource:slot-a:browser-cdp'), false);
  assert.equal(ctx.calls.includes('start-resource:slot-a:dev-server'), true);
  assert.equal(ctx.calls.includes('reload-runner:run-a'), true);
  assert.equal(ctx.calls.includes('resume:run-a'), true);
});

test('release restore starts only the manifest, reloads the exact session, then resumes generation', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'release-a',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'restore-a',
  });

  assert.equal(result.ok, true);
  assert.equal(ctx.runs.get('run-a')!.park?.phase, 'restored');
  assert.equal(ctx.runs.get('run-a')!.park?.restoredGeneration, 4);
  assert.equal(
    ctx.runs.get('run-a')!.park?.recoveryProof?.sessionId,
    ctx.runs.get('run-a')!.park?.recoveryHandle?.sessionId,
  );
  assert.equal(ctx.runs.get('run-a')!.park?.recoveryProof?.acknowledgement.kind, 'structured');
  const start = ctx.calls.indexOf('start-resource:slot-a:browser-cdp');
  const reload = ctx.calls.indexOf('reload-runner:run-a');
  const resume = ctx.calls.indexOf('resume:run-a');
  assert.equal(start >= 0, true);
  assert.equal(start < reload && reload < resume, true);
  assert.match(
    ctx.calls.find((call) => call.startsWith('reload-prompt:')) ?? '',
    /Continue Farmslot run run-a after machine restore[\s\S]*Prior step: monitor[\s\S]*Do not start a fresh run/,
  );
  assert.equal(
    ctx.calls.filter((call) => call.startsWith('start-resource:')).length,
    1,
    'restore must not widen beyond the observed-running manifest',
  );
});

test('stale restore session fails final preflight before capability acquire or resource boot', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'release-before-stale-session',
  });
  // A persisted release park from before the occupancy amendment retained its slot.
  const legacy = ctx.runs.get('run-a')!.park!;
  legacy.slotDisposition = 'retained';
  delete legacy.slotFreedAt;
  delete legacy.preservedWorkspace;
  ctx.slotOwners.set('slot-a', 'run-a');
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  ctx.deps.inspectRecoveryHandle = async () => {
    throw new Error('persisted session path disappeared');
  };
  await assert.rejects(
    () =>
      ctx.service.restore({
        machine: 'machine-a',
        selector: { kind: 'all' },
        execute: true,
        previewId: restorePreview.previewId,
        reviewedTargets: [{ runId: 'run-a', generation: 3 }],
        operationId: 'stale-session-restore',
      }),
    /stale|session path disappeared/,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('acquire-capability:')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
  );
});

test('parked release session appearing after final preflight becomes partial without resume', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'release-before-late-session',
  });
  // A persisted release park from before the occupancy amendment retained its slot.
  const legacy = ctx.runs.get('run-a')!.park!;
  legacy.slotDisposition = 'retained';
  delete legacy.slotFreedAt;
  delete legacy.preservedWorkspace;
  ctx.slotOwners.set('slot-a', 'run-a');
  let inspections = 0;
  ctx.deps.inspectRecoveryHandle = async (_run, _handle, expected) => {
    inspections += 1;
    assert.equal(expected, 'stopped');
    if (inspections >= 4) throw new Error('runner became live after final preflight');
  };
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'late-session',
  });
  assert.equal(result.ok, false);
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'partial');
  assert.equal(ctx.calls.includes('resume:run-a'), false);
});

test('structured continuation rejection prevents generation resume', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'release-before-rejected-acceptance',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  let continuationPrompt = '';
  ctx.deps.reloadRunner = async (_run, _handle, prompt) => {
    continuationPrompt = prompt;
    throw new Error('structured prompt acceptance was not observed');
  };
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'rejected-acceptance',
  });
  assert.match(continuationPrompt, /Continue Farmslot run run-a/);
  assert.equal(result.ok, false);
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'partial');
  assert.equal(ctx.runs.get('run-a')?.engineState?.generation, 3);
  assert.equal(ctx.calls.includes('resume:run-a'), false);
});

test('resume redrive rejection stays paused, advances the fence, and never reports restored', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'orchestration',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'pause-before-redrive-failure',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  ctx.deps.resumeRun = async (runId) => {
    const run = ctx.runs.get(runId)!;
    run.engineState = { ...run.engineState, generation: 4 };
    run.status = 'paused';
    throw new Error('engine redrive acknowledgement failed');
  };
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'redrive-failure',
  });
  const park = ctx.runs.get('run-a')!.park!;
  assert.equal(result.ok, false);
  assert.equal(ctx.runs.get('run-a')?.status, 'paused');
  assert.equal(park.phase, 'partial');
  assert.equal(park.generation, 4);
  assert.equal(park.restoredAt, undefined);
  assert.equal(park.restoredGeneration, undefined);
});

test('restart reconciliation marks interrupted release records partial with residuals', async () => {
  const run = activeRun('run-a', 'slot-a');
  run.status = 'paused';
  run.park = {
    version: 1,
    operationId: 'interrupted',
    previewId: 'pause-x',
    runId: run.id,
    generation: 3,
    machine: 'machine-a',
    slotId: 'slot-a',
    mode: 'release',
    phase: 'resources-stopping',
    prePauseStatus: 'monitoring',
    prePauseCurrentStep: { index: 0, name: 'monitor', status: 'running' },
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [
        {
          resourceId: 'browser-cdp',
          label: 'Browser',
          type: 'browser',
          observedStatus: 'running',
          phase: 'stopping',
          capabilityLeaseIds: [],
        },
      ],
      capabilityLeases: [],
    },
    recoveryHandle: recoveryHandle(run.id, 'slot-a'),
    errors: [],
    residuals: { runner: 'unknown', resources: [] },
    createdAt: '2026-08-21T00:00:00.000Z',
    updatedAt: '2026-08-21T00:00:00.000Z',
  } satisfies MachineParkRecord;
  const ctx = harness([run]);
  ctx.deps.runnerRunning = async () => 'running';

  const reconciled = await ctx.service.reconcile();
  assert.deepEqual(reconciled, { reconciled: 1, partial: 1 });
  assert.equal(ctx.runs.get('run-a')!.park?.phase, 'partial');
  assert.equal(ctx.runs.get('run-a')!.park?.residuals.runner, 'running');
  assert.equal(ctx.runs.get('run-a')!.park?.residuals.resources[0]?.state, 'running');
});

test('restart reconciliation recovers a pre-terminal cancelling intent back to parked', async () => {
  const run = activeRun('run-a', 'slot-a');
  run.status = 'paused';
  run.park = {
    version: 1,
    operationId: 'cancel-interrupted',
    previewId: 'pause-x',
    runId: run.id,
    generation: 3,
    machine: 'machine-a',
    slotId: 'slot-a',
    mode: 'orchestration',
    phase: 'cancelling',
    prePauseStatus: 'monitoring',
    prePauseCurrentStep: { index: 0, name: 'monitor', status: 'running' },
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
    recoveryHandle: null,
    errors: [],
    residuals: { runner: 'running', resources: [] },
    createdAt: '2026-08-21T00:00:00.000Z',
    updatedAt: '2026-08-21T00:00:00.000Z',
  };
  const ctx = harness([run]);

  const result = await ctx.service.reconcile();
  assert.deepEqual(result, { reconciled: 1, partial: 0 });
  assert.equal(ctx.runs.get('run-a')?.park?.phase, 'parked');
});

// ─── ADR-054 free-slot at an operator wait ───

function gateHeldRun(id: string, slotId: string): Run {
  return makeRun({
    id,
    familyId: `family-${id}`,
    flowType: 'dev',
    mode: 'autonomous',
    status: 'human-gating',
    slotId,
    steps: [
      { name: 'complete', status: 'done', outputs: { slotDisposition: 'gate-held' } },
      { name: 'human-gate', status: 'running' },
    ],
    metrics: {
      nudgeCount: 0,
      model: 'sonnet',
      runner: 'claude',
      runnerSessionId: `session-${id}`,
      runnerSessionPath: `/sessions/${id}.jsonl`,
    },
    engineState: { generation: 3 },
  });
}

test('release preview accepts a gate-held run with a declared session reload and marks its slot freed', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const entry = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(entry.eligibility.eligible, true);
  assert.equal(entry.eligibility.code, 'ELIGIBLE_GATE_RELEASE_PAUSE');
  assert.equal(entry.slotDisposition, 'freed');
  assert.equal(preview.eligibleCount, 1);
});

test('gate park final preflight permits an already stopped worker and preserves its gate', async () => {
  const run = gateHeldRun('run-gate', 'slot-a');
  run.decisions = [
    {
      id: 'pending-gate',
      type: 'engine_human_gate',
      title: '',
      description: '',
      actions: [],
      createdAt: '',
    },
  ];
  const decisions = structuredClone(run.decisions);
  const ctx = harness([run]);
  ctx.runnerStates.set(run.id, 'stopped');
  ctx.deps.inspectRecoveryHandle = async (_run, _handle, expected) => {
    assert.equal(expected, 'stopped-or-live');
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: [run.id] },
  });
  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: run.id, generation: 3 }],
  });
  assert.equal(result.outcome, 'complete');
  assert.equal(ctx.slotOwners.get('slot-a'), null);
  assert.equal(ctx.runs.get(run.id)!.status, 'human-gating');
  assert.deepEqual(ctx.runs.get(run.id)!.decisions, decisions);
  assert.equal(ctx.runs.get(run.id)!.park!.phase, 'parked');
});

test('release preview codes a stalled liveness probe apart from an unsupported runner', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  ctx.deps.resolveRecoveryHandle = async () => {
    throw new RunnerLivenessProbeTimeoutError(
      'Cannot determine runner liveness under pane PID 4242: command timed out after 10000ms',
      10_000,
    );
  };

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const entry = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(entry.eligibility.eligible, false);
  // A probe that ran out of time decided nothing about recovery support, so it
  // must not wear the code that means "this runner cannot be recovered".
  assert.equal(entry.eligibility.code, 'RUNNER_LIVENESS_PROBE_TIMEOUT');
  // The budget is carried structurally; a retry decision must never have to
  // parse it back out of the sentence.
  assert.equal(entry.eligibility.details?.probeBudgetMs, 10_000);
});

test('release preview keeps the unsupported code for a real recovery-handle refusal', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  ctx.deps.resolveRecoveryHandle = async () => {
    throw new Error('run has no persisted runner session binding');
  };

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const entry = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(entry.eligibility.code, 'RUNNER_RECOVERY_UNSUPPORTED');
  assert.equal(entry.eligibility.details, undefined);
});

test('release preview rejects a gate-held run whose runner declares no session reload', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  ctx.reloadSupport.set('run-gate', {
    runnerId: 'scripted',
    supported: false,
    reason: "runner 'scripted' declares no persisted session reload capability",
  });

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const entry = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'RUNNER_RELOAD_UNSUPPORTED');
  assert.equal(entry.slotDisposition, 'freed');
  assert.equal(entry.recoveryPolicy.kind, 'runner-session-reload');
  assert.equal(entry.recoveryPolicy.supported, false);
  // Fail closed before any side effect: no manifest capture, no handle probe.
  assert.equal(
    ctx.calls.some((call) => call.startsWith('observe:')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-runner:')),
    false,
  );
});

test('orchestration preview refuses a gate-held run instead of stranding its gate', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'orchestration',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const entry = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'GATE_PARK_REQUIRES_RELEASE');
  assert.equal(entry.slotDisposition, 'retained');
});

test('executing a gate park persists the record before side effects and frees the slot', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  assert.equal(result.outcome, 'complete');
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'parked');
  assert.equal(record.slotDisposition, 'freed');
  assert.ok(record.slotFreedAt, 'slotFreedAt records that ownership was actually released');
  // The park record survives with its slot binding; only slot ownership went away.
  assert.equal(record.slotId, 'slot-a');
  assert.equal(ctx.runs.get('run-gate')!.slotId, 'slot-a');
  assert.equal(ctx.slotOwners.get('slot-a'), null);
  // A gate park keeps the run at its gate: the pending decision stays answerable.
  assert.equal(ctx.runs.get('run-gate')!.status, 'human-gating');
  // Write-ahead ordering: the intent journal lands before the runner is stopped,
  // and the slot is freed only after the last resource stop.
  const journalIndex = ctx.calls.findIndex((call) => call.startsWith('journal-write:'));
  const stopIndex = ctx.calls.findIndex((call) => call.startsWith('stop-runner:'));
  const freeIndex = ctx.calls.findIndex((call) => call.startsWith('free-slot:'));
  const resourceIndex = ctx.calls.findIndex((call) => call.startsWith('stop-resource:'));
  assert.ok(journalIndex >= 0 && journalIndex < stopIndex);
  assert.ok(resourceIndex >= 0 && resourceIndex < freeIndex);
});

test('a gate park that cannot release slot ownership records a partial, not a freed slot', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // Someone else claims the slot mid-park, after the preflight and before the
  // ownership release. Stealing it earlier would just stale the preview.
  const stopResource = ctx.deps.stopResource;
  ctx.deps.stopResource = async (slotId, resourceId) => {
    ctx.slotOwners.set('slot-a', 'run-other');
    return stopResource(slotId, resourceId);
  };

  const result = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  // No record reached `parked`, so the single-run batch reports failed.
  assert.equal(result.outcome, 'failed');
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'partial');
  assert.equal(record.slotFreedAt, undefined);
  assert.ok(record.errors.some((error) => error.action === 'slot.free'));
});

// ─── ADR-054 free-slot: restoring the freed slot (slice 2) ──────────────────

/**
 * A gate park that ran all the way through: worker stopped, manifest resource
 * stopped, branch detached, slot ownership released. Built by executing the
 * real park rather than hand-writing a record, so the restore tests start from
 * a state the park actually produces.
 */
async function freedGateParkHarness(): Promise<Harness> {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'parked', JSON.stringify(record.errors));
  assert.ok(record.slotFreedAt, 'the park released the slot');
  assert.ok(record.preservedWorkspace?.detachedAt, 'the park detached the branch');
  assert.equal(ctx.slotOwners.get('slot-a'), null, 'the slot is free for dispatch');
  ctx.calls.length = 0;
  return ctx;
}

async function previewFreedRestore(ctx: Harness) {
  const preview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  return { preview, entry: preview.runs.find((item) => item.runId === 'run-gate')! };
}

test('restore refuses an occupied hold even when it still names the parked owner', async () => {
  const ctx = await freedGateParkHarness();
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'held');
  const slotRow = ctx.deps.slotRow;
  ctx.deps.slotRow = async (slotId) => {
    const row = await slotRow(slotId);
    return row ? { ...row, phase: 'occupied' } : null;
  };
  ctx.calls.length = 0;
  const result = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result), /occupied/);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('claim-slot:')),
    false,
  );
});

test('restore brings a freed gate park back into its original slot', async () => {
  const ctx = await freedGateParkHarness();

  const { preview, entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, true, JSON.stringify(entry.eligibility));
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_RESTORE');
  assert.deepEqual(entry.restoreTarget, {
    slotId: 'slot-a',
    originalSlotId: 'slot-a',
    disposition: 'freed',
    available: true,
  });

  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-restore',
  });

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'restored');
  // The slot is bound to the run again, and the record says so as a FACT.
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate');
  assert.equal(after.park!.slotFreedAt, undefined);
  assert.ok(after.park!.slotReboundAt, 'the rebind is recorded');
  // The preserved branch is back in the working tree at its recorded tip.
  assert.equal(ctx.workspaces.get('slot-a')?.branch, 'work/run-gate');
  assert.equal(after.park!.preservedWorkspace?.detachedAt, undefined);
  // The worker came back through the persisted session, with structured proof.
  assert.equal(ctx.runnerStates.get('run-gate'), 'running');
  assert.equal(after.park!.recoveryProof?.sessionId, 'session-run-gate');
  assert.equal(after.park!.recoveryProof?.acknowledgement.kind, 'structured');
  // The manifest resource was booted back, and the record says what was done.
  assert.ok(
    after.park!.restoreEffects?.some(
      (effect) => effect.resourceId === 'browser-cdp' && effect.action === 'booted' && effect.ok,
    ),
    JSON.stringify(after.park!.restoreEffects),
  );
  // The gate loop was never cancelled, so the hold leaves the generation alone.
  assert.equal(after.engineState?.generation, 3);
  assert.equal(after.status, 'human-gating');
  // The whole point: the gate is answerable again.
  assert.equal(isGateParkInFlightOrFreed(after), false);
});

test('the slot is re-bound before anything touches the runner or its resources', async () => {
  const ctx = await freedGateParkHarness();
  const { preview } = await previewFreedRestore(ctx);
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-restore-order',
  });

  const claim = ctx.calls.indexOf('claim-slot:slot-a:run-gate');
  const boot = ctx.calls.findIndex((call) => call.startsWith('start-resource:'));
  const reload = ctx.calls.indexOf('reload-runner:run-gate');
  assert.ok(claim >= 0 && boot >= 0 && reload >= 0, ctx.calls.join('\n'));
  // Acting on a slot this run does not own would reach into whatever dispatch
  // handed it to, so ownership comes first — always.
  assert.ok(claim < boot, 'the slot is claimed before a resource is booted');
  assert.ok(claim < reload, 'the slot is claimed before the worker is reloaded');
  // And the write-ahead marker is dropped once the transition finished.
  assert.equal(ctx.restoreSlotJournals.size, 0);
});

// ─── MANUAL-000122: cross-slot re-dispatch of a freed gate park ─────────────
//
// The original slot is gone — a successor took it, which is what freeing it was
// FOR — so the restore puts the run into another free slot on the same machine
// instead of stranding it until the successor happens to finish.

/**
 * A freed gate park whose original slot a successor holds, with one eligible
 * re-home candidate standing by.
 *
 * The candidate is a sibling worktree: it shares the park's object store, so
 * the preserved branch ref resolves there at the recorded tip. That is exactly
 * what distinguishes it from an independent clone, and every refusal test below
 * takes this fixture and breaks ONE of its proofs.
 */
async function rehomeHarness(): Promise<Harness> {
  const ctx = await freedGateParkHarness();
  ctx.slotOwners.set('slot-a', 'run-successor');
  ctx.slotLifecycles.set('slot-a', 'busy');
  ctx.spareSlots.set('slot-b', {
    project: 'example-mobile-farm',
    resources: { 'browser-cdp': { status: 'running' } },
  });
  ctx.workspaces.set('slot-b', { branch: 'main', headSha: 'sha-main', dirtyPaths: [] });
  ctx.branchTips.set('slot-b:work/run-gate', 'sha-run-gate');
  ctx.sessionPortability.set('claude', 'machine');
  return ctx;
}

test('a taken original slot re-homes the restore onto another free slot', async () => {
  const ctx = await rehomeHarness();

  const { preview, entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, true, JSON.stringify(entry.eligibility));
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_REHOME');
  // The alternative target is VISIBLE before the operator commits, and it names
  // both ends of the move — a preview that showed only the new slot would read
  // as if the park had been taken there.
  assert.deepEqual(entry.restoreTarget, {
    slotId: 'slot-b',
    originalSlotId: 'slot-a',
    disposition: 'freed',
    available: true,
  });
  // Read-only: the preview has changed nothing on either slot.
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.equal(ctx.slotOwners.get('slot-b'), undefined);
  assert.equal(ctx.runs.get('run-gate')!.park!.rehome, undefined);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('claim-slot:')),
    false,
    ctx.calls.join('\n'),
  );

  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome',
  });

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'restored');
  // The record and the run BOTH moved, which is the whole mechanism: every
  // later step resolves its target through one or the other.
  assert.equal(after.park!.slotId, 'slot-b');
  assert.equal(after.slotId, 'slot-b');
  assert.deepEqual(
    { from: after.park!.rehome?.fromSlotId, to: after.park!.rehome?.toSlotId },
    { from: 'slot-a', to: 'slot-b' },
  );
  // The successor keeps the slot it was given. Re-homing takes nothing back.
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.equal(ctx.slotOwners.get('slot-b'), 'run-gate');
  // The preserved branch is checked out on the NEW slot at its recorded tip,
  // and the old slot is left exactly as the successor has it.
  assert.equal(ctx.workspaces.get('slot-b')?.branch, 'work/run-gate');
  assert.equal(ctx.workspaces.get('slot-a')?.branch, null);
  assert.equal(after.park!.preservedWorkspace?.detachedAt, undefined);
  // The conversation did not move: same session, reloaded on the new slot's
  // tmux session, with a structured acknowledgement.
  assert.equal(after.park!.recoveryProof?.sessionId, 'session-run-gate');
  assert.equal(after.park!.recoveryProof?.acknowledgement.kind, 'structured');
  assert.equal(terminalHandle(after.park!.recoveryHandle).target.session, 'session-slot-b');
  // Every restore stage landed, and the freed-slot obligation is discharged.
  assert.equal(machineParkRestoreComplete(after.park!.restoreProgress), true);
  assert.equal(after.park!.slotFreedAt, undefined);
  assert.equal(isGateParkInFlightOrFreed(after), false);
});

test('the re-home is written before the slot it names is claimed', async () => {
  const ctx = await rehomeHarness();
  const { preview } = await previewFreedRestore(ctx);
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-order',
  });

  const moved = ctx.calls.indexOf('set-run-slot:run-gate:slot-b');
  const claim = ctx.calls.indexOf('claim-slot:slot-b:run-gate');
  assert.ok(moved >= 0 && claim >= 0, ctx.calls.join('\n'));
  // Write-ahead, for the same reason `slotFreedAt` is: a crash between the two
  // writes has to leave the repair path a marker saying which slot this record
  // is homed to, or it re-drives the rebind against the slot a successor holds.
  assert.ok(moved < claim, 'the re-home is recorded before the claim');
});

test('a crash after the re-home claim repairs into the new slot', async () => {
  const ctx = await rehomeHarness();
  const { preview } = await previewFreedRestore(ctx);
  // Die inside the restore, after the slot has been claimed and the record
  // re-homed. That is the window the write-ahead marker exists for.
  ctx.rehostPlans.set('run-gate:slot-b', { ok: false, reason: 'pane vanished mid-restore' });
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-crash',
  });
  const mid = ctx.runs.get('run-gate')!;
  assert.equal(mid.park!.slotId, 'slot-b', 'the record is homed to the new slot');
  assert.ok(ctx.restoreSlotJournals.size > 0, 'the write-ahead marker survives the failure');

  // The repair re-drives the fleet-visible stages against the RE-HOMED slot.
  // Reading the journalled snapshot's slot would send it at slot-a, which the
  // successor holds — and record a slot-taken refusal for a restore that had
  // already chosen a different home.
  ctx.calls.length = 0;
  await ctx.service.reconcile();
  assert.equal(ctx.slotOwners.get('slot-b'), 'run-gate');
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.equal(
    ctx.calls.some((call) => call === 'claim-slot:slot-a:run-gate'),
    false,
    ctx.calls.join('\n'),
  );
  assert.equal(ctx.runs.get('run-gate')!.park!.restoreRefusal?.code, undefined);
});

test('a crash between the re-home record write and the run write repairs the run onto the new slot', async () => {
  const ctx = await rehomeHarness();
  const { preview } = await previewFreedRestore(ctx);
  // The window the two durable writes leave open: the record's move is on
  // disk, the run's is not. Every restore dependency that resolves through
  // `run.slotId` — the workspace inspection, the checkout, the park host
  // options, the reload — would drive the OLD slot's worktree while the claim
  // and the reload point at the new one.
  ctx.failRunSlotPersist.value = true;
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-torn-write',
  });
  const mid = ctx.runs.get('run-gate')!;
  assert.equal(mid.park!.slotId, 'slot-b', 'the record moved');
  assert.equal(mid.slotId, 'slot-a', 'the run write never landed');
  assert.ok(ctx.restoreSlotJournals.size > 0, 'the write-ahead marker survives');

  // The repair re-enters the rebind with the record ALREADY on slot-b, so a
  // run write conditioned on "did this call move the record" would never fire
  // and the divergence would outlive every retry.
  ctx.failRunSlotPersist.value = false;
  ctx.calls.length = 0;
  await ctx.service.reconcile();
  const repaired = ctx.runs.get('run-gate')!;
  assert.equal(repaired.slotId, 'slot-b', 'the repair moved the run onto the re-home target');
  assert.equal(repaired.park!.slotId, 'slot-b');
  assert.equal(ctx.slotOwners.get('slot-b'), 'run-gate');
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  // And the branch went back into the TARGET's tree, not the one the run was
  // still nominally on.
  assert.equal(ctx.workspaces.get('slot-b')?.branch, 'work/run-gate');
});

test('a lost claim rolls the whole re-home back rather than leaving it half moved', async () => {
  const ctx = await rehomeHarness();
  // The row reads free, so the write-ahead lands, and the CAS then loses.
  ctx.failClaims.add('slot-b');
  const before = ctx.runs.get('run-gate')!;
  const originalHandleSession = terminalHandle(before.park!.recoveryHandle).target.session;

  const { preview } = await previewFreedRestore(ctx);
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-claim-lost',
  });

  const after = ctx.runs.get('run-gate')!;
  // Record, run and handle all go back together. A partial rollback leaves the
  // exact inconsistency the write-ahead exists to avoid: a record naming a slot
  // this run does not own.
  assert.equal(after.park!.slotId, 'slot-a');
  assert.equal(after.slotId, 'slot-a');
  assert.equal(terminalHandle(after.park!.recoveryHandle).target.session, originalHandleSession);
  // And no move is claimed. A record that never took a slot must not say it
  // moved — the next attempt would then re-home FROM the slot it lost, throwing
  // away the true original.
  assert.equal(after.park!.rehome, undefined);
  assert.equal(ctx.slotOwners.get('slot-b'), undefined, 'the candidate is untouched');
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.deepEqual(
    [...parkPreservedSlotIds([after]).keys()],
    ['slot-a'],
    'the exemption stays on the slot that holds the detached HEAD',
  );
});

test('a re-home chained after a failed restore still names the slot the park freed', async () => {
  const ctx = await rehomeHarness();
  ctx.spareSlots.set('slot-c', {
    project: 'example-mobile-farm',
    resources: { 'browser-cdp': { status: 'running' } },
  });
  ctx.workspaces.set('slot-c', { branch: 'main', headSha: 'sha-main', dirtyPaths: [] });
  ctx.branchTips.set('slot-c:work/run-gate', 'sha-run-gate');
  // The first re-home CLAIMS slot-b and then fails at the CHECKOUT, so the move
  // is real and durable while the branch stays detached in slot-a — which is
  // what leaves a second re-home something to carry.
  ctx.failReattach.add('slot-b');

  const first = await previewFreedRestore(ctx);
  assert.equal(first.entry.restoreTarget.slotId, 'slot-b');
  const firstResult = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: first.preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-first-hop',
  });
  const midway = ctx.runs.get('run-gate')!;
  assert.equal(midway.park!.slotId, 'slot-b');
  assert.equal(midway.park!.rehome?.fromSlotId, 'slot-a');
  // The EXECUTE result reports the same two ends the preview does. Both readers
  // must derive the origin the same way, or a client sees the move collapse
  // depending on which call it happened to make.
  assert.equal(
    firstResult.runs.find((entry) => entry.runId === 'run-gate')?.restoreTarget.originalSlotId,
    'slot-a',
  );
  // A preview taken NOW must still distinguish the two ends. Reading the origin
  // off `record.slotId` here reports slot-b as both, and every client collapses
  // the move to "restoring into slot-b (was slot-b)".
  const midPreview = await previewFreedRestore(ctx);
  assert.equal(midPreview.entry.restoreTarget.originalSlotId, 'slot-a');

  // A rival takes slot-b, so the retry has to re-home a second time.
  ctx.slotOwners.set('slot-b', 'run-rival');
  ctx.slotLifecycles.set('slot-b', 'busy');
  ctx.failReattach.delete('slot-b');
  const second = await previewFreedRestore(ctx);
  assert.equal(second.entry.restoreTarget.slotId, 'slot-c');
  assert.equal(second.entry.restoreTarget.originalSlotId, 'slot-a');
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: second.preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-second-hop',
  });
  const chained = ctx.runs.get('run-gate')!;
  assert.equal(chained.park!.slotId, 'slot-c');
  assert.equal(chained.slotId, 'slot-c');
  // The ORIGIN, not the previous hop. slot-b never held the detached commit;
  // naming it would move dispatch's exemption off slot-a, whose working tree is
  // the one actually sitting on it.
  assert.equal(chained.park!.rehome?.fromSlotId, 'slot-a');
  assert.equal(chained.park!.rehome?.toSlotId, 'slot-c');
  assert.equal(ctx.workspaces.get('slot-c')?.branch, 'work/run-gate');
});

test('a slot that is merely preparing is waited for, never re-homed off', async () => {
  const ctx = await rehomeHarness();
  // Not taken: still this run's, just not ready yet. Re-homing here would give
  // up a slot about to come back AND tell the operator a successor took it.
  ctx.slotOwners.set('slot-a', null);
  ctx.slotLifecycles.set('slot-a', 'preparing');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_SLOT_TAKEN');
  assert.match(entry.eligibility.reason, /'preparing', not ready/);
  assert.equal(entry.restoreTarget.slotId, 'slot-a');
  assert.equal(entry.restoreTarget.originalSlotId, 'slot-a');
  assert.equal(ctx.slotOwners.get('slot-b'), undefined, 'no candidate was touched');
});

test('a repair whose claim races does not drag the run back off its home', async () => {
  const ctx = await rehomeHarness();
  const { preview } = await previewFreedRestore(ctx);
  // The torn state: the record's move is durable, the run's is not.
  ctx.failRunSlotPersist.value = true;
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehome-before-repair',
  });
  assert.equal(ctx.runs.get('run-gate')!.park!.slotId, 'slot-b');
  assert.equal(ctx.runs.get('run-gate')!.slotId, 'slot-a', 'the run is behind the record');

  // The repair re-enters the rebind with the record ALREADY at slot-b, lands
  // the run write, and then loses the claim. Rolling back there would put the
  // run back on slot-a and re-create the torn state the repair exists to
  // close — on every retry, forever.
  ctx.failRunSlotPersist.value = false;
  ctx.failClaims.add('slot-b');
  await ctx.service.reconcile();

  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.slotId, 'slot-b', 'the record stayed on its home');
  assert.equal(after.slotId, 'slot-b', 'and the run converged onto it');
  assert.equal(after.park!.rehome?.fromSlotId, 'slot-a');
  assert.equal(after.park!.rehome?.toSlotId, 'slot-b');

  // With the claim race gone, the repair finishes the rest.
  ctx.failClaims.delete('slot-b');
  await ctx.service.reconcile();
  assert.equal(ctx.slotOwners.get('slot-b'), 'run-gate');
  assert.equal(ctx.workspaces.get('slot-b')?.branch, 'work/run-gate');
});

test('a partial after a re-home names the slot the transition reached', async () => {
  const ctx = await rehomeHarness();
  // The rebind lands on slot-b and the checkout then fails, so the call
  // settles `partial` with the record homed somewhere other than where it
  // started.
  ctx.failReattach.add('slot-b');

  const refused = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.code, 'RESTORE_PARTIAL');
  // The POST-transition slot. Reporting the snapshot taken before the call
  // would name slot-a — the one a successor holds — which is exactly where an
  // operator reading this refusal would go looking for their run.
  assert.equal(refused.slotId, 'slot-b');
  assert.equal(ctx.runs.get('run-gate')!.park!.slotId, 'slot-b');
});

test('a machine refusing dispatches under pressure is not re-homed onto', async () => {
  const ctx = await rehomeHarness();
  // A re-home IS a dispatch onto a slot, so it takes the same admission gate a
  // new run does. Landing a restored worker on a machine dispatch is refusing
  // to use would be the one path around it.
  ctx.pressureRejectedMachines.add('machine-a');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(entry.eligibility.reason, /sustained pressure/);
  assert.equal(entry.restoreTarget.slotId, 'slot-a');
  assert.equal(ctx.runs.get('run-gate')!.park!.rehome, undefined);
});

test('a candidate whose detached HEAD another park preserves outscores a stale sibling', async () => {
  const ctx = await rehomeHarness();
  // Registered FIRST, so it wins a tie. Without dispatch's detached-HEAD
  // exemption both candidates carry the stale-branch penalty and this one is
  // picked; with it, the preserved sibling scores clean and wins.
  ctx.spareSlots.clear();
  ctx.spareSlots.set('slot-stale', {
    project: 'example-mobile-farm',
    resources: { 'browser-cdp': { status: 'running' } },
    branch: 'feat/abandoned',
    linkedWorktree: true,
  });
  ctx.spareSlots.set('slot-preserved', {
    project: 'example-mobile-farm',
    resources: { 'browser-cdp': { status: 'running' } },
    branch: 'HEAD',
    headSha: 'sha-other-park',
    linkedWorktree: true,
  });
  for (const slot of ['slot-stale', 'slot-preserved']) {
    ctx.workspaces.set(slot, { branch: 'main', headSha: 'sha-main', dirtyPaths: [] });
    ctx.branchTips.set(`${slot}:work/run-gate`, 'sha-run-gate');
  }
  // Another run's park detached slot-preserved's HEAD and its branch ref
  // survives, which is exactly what makes the slot safe to dispatch over.
  const neighbour = gateHeldRun('run-neighbour', 'slot-preserved');
  neighbour.park = {
    ...gateHeldRun('run-neighbour', 'slot-preserved').park!,
  } as never;
  ctx.runs.set('run-neighbour', {
    ...neighbour,
    status: 'human-gating',
    park: {
      version: 1,
      operationId: 'neighbour-op',
      previewId: 'neighbour-preview',
      runId: 'run-neighbour',
      generation: 1,
      machine: 'machine-a',
      slotId: 'slot-preserved',
      mode: 'release',
      phase: 'parked',
      slotDisposition: 'freed',
      slotFreedAt: '2026-08-21T00:00:00.000Z',
      prePauseStatus: 'human-gating',
      prePauseCurrentStep: { index: 0, name: 'human-gate', status: 'running' },
      resourceManifest: {
        capturedAt: '2026-08-21T00:00:00.000Z',
        resources: [],
        capabilityLeases: [],
      },
      recoveryHandle: null,
      preservedWorkspace: {
        branch: 'work/run-neighbour',
        headSha: 'sha-other-park',
        detachedAt: '2026-08-21T00:00:00.000Z',
      },
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: '2026-08-21T00:00:00.000Z',
      updatedAt: '2026-08-21T00:00:00.000Z',
    },
  } as never);

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_REHOME');
  assert.equal(entry.restoreTarget.slotId, 'slot-preserved');
});

test('the preview does not re-run the proofs the re-home resolver already made', async () => {
  const ctx = await rehomeHarness();
  await previewFreedRestore(ctx);
  // Asking twice costs a second round of git and tmux reads per candidate AND
  // can answer differently, which would leave the preview refusing a target its
  // own resolver had just approved.
  const hostChecks = ctx.calls.filter((call) =>
    call.startsWith('inspect-park-host:run-gate:slot-b:'),
  );
  assert.equal(hostChecks.length, 1, ctx.calls.join('\n'));
  const tipChecks = ctx.calls.filter((call) => call === 'branch-tip:slot-b:work/run-gate');
  assert.equal(tipChecks.length, 1, ctx.calls.join('\n'));
});

test('a runner whose session is workspace-scoped is refused rather than re-homed', async () => {
  const ctx = await rehomeHarness();
  // The registry's real default. Claude and Codex key their session stores by
  // working directory, so a reload in another slot would start a FRESH
  // conversation and report a successful restore over a run that lost its
  // context — the one outcome worse than refusing.
  ctx.sessionPortability.set('claude', 'workspace');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'RESTORE_REHOME_SESSION_NOT_PORTABLE');
  assert.match(entry.eligibility.reason, /claude/);
  assert.equal(entry.restoreTarget.slotId, 'slot-a', 'the target stays the original');

  const refused = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(refused.ok === false && refused.code, 'RESTORE_REHOME_SESSION_NOT_PORTABLE');
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'parked');
  assert.equal(after.park!.slotId, 'slot-a');
  assert.equal(after.park!.rehome, undefined);
  assert.equal(ctx.slotOwners.get('slot-b'), undefined, 'the candidate is untouched');
});

test('re-home refuses a candidate that cannot reach the preserved branch tip', async () => {
  const ctx = await rehomeHarness();
  // An independent clone rather than a sibling worktree: the branch name may
  // exist there, but not at the commit the park detached from.
  ctx.branchTips.set('slot-b:work/run-gate', 'sha-somewhere-else');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(entry.eligibility.reason, /slot-b/);
  assert.match(entry.eligibility.reason, /sha-somewhere-else/);
  assert.equal(ctx.runs.get('run-gate')!.park!.slotId, 'slot-a');
});

test('re-home refuses a candidate whose working tree is dirty', async () => {
  const ctx = await rehomeHarness();
  ctx.workspaces.set('slot-b', {
    branch: 'main',
    headSha: 'sha-main',
    dirtyPaths: [' M src/leftover.ts'],
  });

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(entry.eligibility.reason, /leftover/);
});

test('re-home refuses a candidate that declares less than the park released', async () => {
  const ctx = await rehomeHarness();
  // No `browser-cdp`. Restoring here would settle `restored` having booted less
  // than the park stopped, and the run would come back without its resource.
  ctx.spareSlots.set('slot-b', { project: 'example-mobile-farm', resources: {} });

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(entry.eligibility.reason, /browser-cdp/);
});

test('re-home refuses a candidate whose host cannot take the persisted session', async () => {
  const ctx = await rehomeHarness();
  ctx.parkHosts.set('run-gate:slot-b', { ok: false, reason: 'a foreign worker holds that pane' });

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_NO_REHOME_TARGET');
  assert.match(entry.eligibility.reason, /foreign worker/);
});

test('a machine with no free slot keeps the plain RESTORE_SLOT_TAKEN refusal', async () => {
  const ctx = await rehomeHarness();
  ctx.spareSlots.clear();

  // Nowhere to move to, so the original really is this run's only home and
  // "wait for it" is the right instruction. Reporting a re-home failure here
  // would blame the feature for a machine that is simply full.
  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'RESTORE_SLOT_TAKEN');
  assert.match(entry.eligibility.reason, /run-successor/);
  assert.equal(entry.restoreTarget.slotId, 'slot-a');
  assert.equal(ctx.runs.get('run-gate')!.park!.rehome, undefined);
});

test('a free original slot is never abandoned for a better-scoring neighbour', async () => {
  const ctx = await freedGateParkHarness();
  ctx.spareSlots.set('slot-b', {
    project: 'example-mobile-farm',
    resources: { 'browser-cdp': { status: 'running' } },
  });
  ctx.sessionPortability.set('claude', 'machine');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_RESTORE');
  assert.equal(entry.restoreTarget.slotId, 'slot-a');
  assert.equal(entry.restoreTarget.originalSlotId, 'slot-a');
  assert.equal(ctx.runs.get('run-gate')!.park!.rehome, undefined);
});

test('restore refuses RESTORE_SLOT_TAKEN without touching anything', async () => {
  const ctx = await freedGateParkHarness();
  // Dispatch handed the freed slot to another run, which is exactly what
  // freeing it was for.
  ctx.slotOwners.set('slot-a', 'run-successor');
  ctx.slotLifecycles.set('slot-a', 'busy');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'RESTORE_SLOT_TAKEN');
  assert.match(entry.eligibility.reason, /run-successor/);
  assert.equal(entry.restoreTarget.available, false);

  const refused = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.code, 'RESTORE_SLOT_TAKEN');

  const after = ctx.runs.get('run-gate')!;
  // Still parked, still freed, still answerable once the slot comes back.
  assert.equal(after.park!.phase, 'parked');
  assert.ok(after.park!.slotFreedAt);
  assert.equal(after.park!.slotReboundAt, undefined);
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor', 'the successor keeps its slot');
  assert.equal(ctx.runnerStates.get('run-gate'), 'stopped');
  assert.equal(ctx.workspaces.get('slot-a')?.branch, null, 'the branch stays detached');
  assert.equal(
    ctx.calls.some(
      (call) =>
        call.startsWith('claim-slot:') ||
        call.startsWith('reattach-workspace:') ||
        call.startsWith('reload-runner:') ||
        call.startsWith('start-resource:') ||
        call.startsWith('restore-journal-write:'),
    ),
    false,
    ctx.calls.join('\n'),
  );
  // The reason is durable, so a client that reconnects can still explain it.
  assert.equal(after.park!.restoreRefusal?.code, 'RESTORE_SLOT_TAKEN');
  assert.match(after.park!.restoreRefusal!.reason, /run-successor/);
});

test('restore refuses when the successor left uncommitted work in the tree', async () => {
  const ctx = await freedGateParkHarness();
  ctx.workspaces.set('slot-a', {
    branch: null,
    headSha: 'sha-run-gate',
    dirtyPaths: [' M src/successor.ts'],
  });

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'RESTORE_WORKSPACE_UNAVAILABLE');
  assert.match(entry.eligibility.reason, /uncommitted changes/);

  const refused = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.code, 'RESTORE_WORKSPACE_UNAVAILABLE');
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'parked');
  assert.ok(after.park!.slotFreedAt, 'nothing was re-bound');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('reattach-workspace:')),
    false,
    'a checkout would carry the successor changes onto the parked branch',
  );
});

test('restore refuses when the preserved branch moved off the recorded tip', async () => {
  const ctx = await freedGateParkHarness();
  ctx.branchTips.set('slot-a:work/run-gate', 'sha-someone-rebased');

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'RESTORE_WORKSPACE_UNAVAILABLE');
  assert.match(entry.eligibility.reason, /sha-someone-rebased/);
  assert.ok(ctx.runs.get('run-gate')!.park!.slotFreedAt);
});

test('restore refuses when the persisted runner session cannot be re-hosted', async () => {
  const ctx = await freedGateParkHarness();
  ctx.parkHosts.set('run-gate', {
    ok: false,
    reason: 'Persisted runner session path is unavailable: /sessions/run-gate.jsonl',
  });

  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'RESTORE_RUNNER_RELOAD_FAILED');

  const refused = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(refused.ok, false);
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'parked');
  assert.ok(after.park!.slotFreedAt);
  // The worker is still stopped, so the run stays fenced out of its own gate.
  assert.equal(isGateParkInFlightOrFreed(after), true);
});

test('a re-hosted pane lands on the record and the agent context together', async () => {
  const ctx = await freedGateParkHarness();
  const rehosted = {
    ...recoveryHandle('run-gate', 'slot-a'),
    target: {
      session: 'slot-a',
      window: 'worker',
      pane: null,
      paneId: '%777',
      target: 'slot-a:worker',
    },
  };
  ctx.parkHosts.set('run-gate', { ok: true, disposition: 'rehost', recoveryHandle: rehosted });

  const { preview } = await previewFreedRestore(ctx);
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'freed-slot-rehost',
  });

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  // The record is what a later restore reads; the context is what the operator's
  // attach reads. One without the other leaves someone staring at a dead pane.
  assert.equal(
    terminalHandle(ctx.runs.get('run-gate')!.park!.recoveryHandle).target.paneId,
    '%777',
  );
  assert.ok(ctx.calls.includes('rebind-context:run-gate:%777'));
});

test('restart finishes the fleet-visible restore stages a crash interrupted', async () => {
  const ctx = await freedGateParkHarness();
  const record = ctx.runs.get('run-gate')!.park!;
  // The crash shape: the marker is on disk and the claim landed, but the branch
  // is still detached. Recovery has to finish the stages that strand the fleet
  // without an operator — the slot binding and the checkout — and no more.
  await ctx.deps.writeIntentJournal('restore-slot', [structuredClone(record)], 'run-gate');
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'busy');

  await ctx.service.reconcile();

  const after = ctx.runs.get('run-gate')!;
  assert.ok(after.park!.slotReboundAt, 'the slot is bound to the run again');
  assert.equal(ctx.workspaces.get('slot-a')?.branch, 'work/run-gate');
  assert.equal(after.park!.preservedWorkspace?.detachedAt, undefined);
  assert.deepEqual(after.park!.restoreProgress?.completed, ['rebind', 'reattach']);
  assert.equal(after.park!.restoreProgress?.attempting, undefined);
  // Reacquiring capabilities and relaunching a worker are the operator's
  // restore to ask for, so the obligation — and its marker — survive.
  assert.ok(after.park!.slotFreedAt, 'the record still owes the remaining stages');
  assert.equal(ctx.restoreSlotJournals.size, 1, 'the marker outlives the partial repair');
  // Occupancy has moved even though the obligation has not: the run is sitting
  // in that slot, so nothing may offer it to dispatch.
  assert.equal(isSlotFreedByPark(after), false);
});

test('a restore that crashed before the checkout keeps its marker and its detached branch', async () => {
  const ctx = await freedGateParkHarness();
  const record = ctx.runs.get('run-gate')!.park!;
  await ctx.deps.writeIntentJournal('restore-slot', [structuredClone(record)], 'run-gate');
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'busy');
  // The successor left the tree dirty, so the checkout cannot land.
  ctx.workspaces.set('slot-a', {
    branch: null,
    headSha: 'sha-run-gate',
    dirtyPaths: [' M src/successor.ts'],
  });

  await ctx.service.reconcile();

  const after = ctx.runs.get('run-gate')!;
  // Dropping the marker here is what left a branch out of its working tree with
  // nothing recording that a restore still owed the checkout.
  assert.equal(ctx.restoreSlotJournals.size, 1, 'the marker survives an unfinished stage');
  assert.equal(after.park!.restoreProgress?.attempting, 'reattach');
  assert.ok(after.park!.preservedWorkspace?.detachedAt, 'the branch is still detached');
  assert.ok(after.park!.slotFreedAt);
});

test('restart abandons a restore-slot transition whose slot a rival took', async () => {
  const ctx = await freedGateParkHarness();
  const record = ctx.runs.get('run-gate')!.park!;
  await ctx.deps.writeIntentJournal('restore-slot', [structuredClone(record)], 'run-gate');
  ctx.slotOwners.set('slot-a', 'run-successor');
  ctx.slotLifecycles.set('slot-a', 'busy');

  await ctx.service.reconcile();

  const after = ctx.runs.get('run-gate')!;
  // Back to being an ordinary freed park, which is exactly where a fresh
  // restore attempt starts. Keeping the marker would re-drive a claim that can
  // never succeed on its own.
  assert.ok(after.park!.slotFreedAt);
  assert.equal(after.park!.restoreRefusal?.code, 'RESTORE_SLOT_TAKEN');
  assert.equal(ctx.restoreSlotJournals.size, 0);
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
});

test('a run whose restore was refused can still be cancelled', async () => {
  const ctx = await freedGateParkHarness();
  ctx.slotOwners.set('slot-a', 'run-successor');
  ctx.slotLifecycles.set('slot-a', 'busy');
  const refused = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(refused.ok, false);

  assert.equal(await ctx.service.prepareRunCancel('run-gate'), true);
  assert.equal(ctx.runs.get('run-gate')!.park!.phase, 'cancelling');
  await ctx.service.finalizeRunCancel('run-gate', [{ name: 'slot.release', status: 'skipped' }]);

  assert.equal(ctx.runs.get('run-gate')!.park, null, 'the park record is cleared');
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor', 'the successor keeps the slot');
});

test('a reload that starts the worker without acknowledgement still owes the gate a restore', async () => {
  const ctx = await freedGateParkHarness();
  // The exact shape: the process really starts, so occupancy and residuals both
  // look healthy, and only the acknowledgement is missing.
  ctx.deps.reloadRunner = async (run) => {
    ctx.calls.push(`reload-runner:${run.id}`);
    ctx.runnerStates.set(run.id, 'running');
    throw new Error('structured acceptance never arrived');
  };

  const refused = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(refused.ok, false);

  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.recoveryProof, undefined, 'nothing acknowledged the reload');
  assert.equal(after.park!.restoreProgress?.attempting, 'reload');
  // The slot is bound and the worker is running, so every occupancy reader says
  // this run is healthy. Only the stage record knows the restore is unfinished,
  // and that is what has to keep the gate closed.
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate');
  assert.equal(ctx.runnerStates.get('run-gate'), 'running');
  assert.equal(isSlotFreedByPark(after), false, 'the run occupies its slot again');
  assert.equal(needsGateParkRestore(after), true, 'and still owes the rest of its restore');
  assert.equal(isGateParkInFlightOrFreed(after), true, 'so the gate stays fenced');
});

test('the retry of a half-finished restore re-runs its stages instead of the ordinary path', async () => {
  const ctx = await freedGateParkHarness();
  // Fail in the resource stage, i.e. after the slot came back and before
  // anything re-created the pane the successor destroyed.
  const startResource = ctx.deps.startResource;
  ctx.deps.startResource = async () => ({ ok: false, detail: 'boot hook exploded' });

  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, false);
  const halfway = ctx.runs.get('run-gate')!;
  assert.ok(halfway.park!.slotFreedAt, 'the record still owes freed-slot stages');
  assert.deepEqual(halfway.park!.restoreProgress?.completed, ['rebind', 'reattach']);
  // Read out now: the harness hands back the live run object, so a later read
  // of the same reference would report the retry's values, not this attempt's.
  const firstAttemptId = halfway.park!.restoreProgress?.operationId;

  // Clearing `slotFreedAt` at the rebind made this preview take the ordinary
  // path, which probes the recorded pane and refuses RECOVERY_HANDLE_STALE for
  // a pane the restore itself was supposed to re-create.
  const { entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, true, JSON.stringify(entry.eligibility));
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_RESTORE');

  ctx.deps.startResource = startResource;
  const retried = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(retried.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.slotFreedAt, undefined, 'the obligation ends when every stage lands');
  // This attempt's own history, in the order it ran them. Carrying the previous
  // attempt's stages forward would let the record claim a stage landed here
  // that landed somewhere else, under conditions that may no longer hold.
  assert.deepEqual(after.park!.restoreProgress?.completed, [
    'rebind',
    'reattach',
    'reacquire',
    'reload',
  ]);
  assert.notEqual(after.park!.restoreProgress?.operationId, firstAttemptId);
  assert.equal(ctx.restoreSlotJournals.size, 0);
});

test("a new attempt records its own stages, not the previous one's", async () => {
  const ctx = await freedGateParkHarness();
  const startResource = ctx.deps.startResource;
  ctx.deps.startResource = async () => ({ ok: false, detail: 'boot hook exploded' });
  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, false);
  assert.deepEqual(ctx.runs.get('run-gate')!.park!.restoreProgress?.completed, [
    'rebind',
    'reattach',
  ]);

  // The retry cannot even take the slot back, so it has completed nothing. A
  // `rebind` the PREVIOUS attempt landed says nothing about a slot a rival has
  // since taken, and carrying it forward would let this attempt claim it.
  ctx.deps.startResource = startResource;
  ctx.deps.claimSlotOwnership = async () => false;
  ctx.slotOwners.set('slot-a', null);
  ctx.slotLifecycles.set('slot-a', 'ready');
  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, false);

  const progress = ctx.runs.get('run-gate')!.park!.restoreProgress;
  assert.deepEqual(progress?.completed, []);
  assert.equal(progress?.attempting, 'rebind');
});

test('a retry repairs an attach target the previous attempt left on a dead pane', async () => {
  const ctx = await freedGateParkHarness();
  const rehosted = {
    ...recoveryHandle('run-gate', 'slot-a'),
    target: {
      session: 'slot-a',
      window: 'worker',
      pane: null,
      paneId: '%555',
      target: 'slot-a:worker',
    },
  };
  let hostCalls = 0;
  ctx.deps.rehostParkTarget = async () => {
    hostCalls += 1;
    // The first attempt re-hosts. By the retry the pane it created IS the
    // recorded one, so the plan is `exact` — which is exactly the shape that
    // used to skip the context write and leave the repair undone.
    return hostCalls === 1
      ? { ok: true, disposition: 'rehost', recoveryHandle: rehosted }
      : { ok: true, disposition: 'exact', recoveryHandle: rehosted };
  };
  let contextWrites = 0;
  const rebindContext = ctx.deps.rebindAgentContextTarget;
  ctx.deps.rebindAgentContextTarget = async (run, handle) => {
    contextWrites += 1;
    // Dies between the record write and the context write, which is what left
    // an operator's attach pointing at the pane the successor destroyed.
    if (contextWrites === 1) throw new Error('context store unavailable');
    return rebindContext(run, handle);
  };

  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, false);
  assert.equal(
    terminalHandle(ctx.runs.get('run-gate')!.park!.recoveryHandle).target.paneId,
    '%555',
  );

  const retried = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(retried.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  // The retry re-ran the stage rather than skipping it because the record
  // already looked right, so both targets agree again.
  assert.equal(contextWrites, 2);
  assert.ok(ctx.calls.includes('rebind-context:run-gate:%555'));
});

test('a record that owes a restore is never settled as a zero-effect repair', async () => {
  const ctx = await freedGateParkHarness();
  const parked = ctx.runs.get('run-gate')!;
  // Codex's shape: a record written before stages were tracked, so it cleared
  // its freed marker at the rebind. Its workspace is reattached and its
  // residuals read running, so every "did this park do anything" signal says
  // no. Zero-effect repair settles `restored` with no stages and no proof —
  // which drops the consumption fence, and the next answer skips restoring.
  parked.park = {
    ...parked.park!,
    phase: 'partial',
    slotFreedAt: undefined,
    slotReboundAt: '2026-08-21T00:00:22.000Z',
    restoreProgress: undefined,
    preservedWorkspace: { branch: 'work/run-gate', headSha: 'sha-run-gate' },
    residuals: { runner: 'running', resources: [] },
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
  };
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'busy');

  const { entry } = await previewFreedRestore(ctx);

  assert.notEqual(
    entry.eligibility.code,
    'ELIGIBLE_ZERO_EFFECT_REPAIR',
    'a run that owes a restore has had effects by definition',
  );
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_RESTORE');

  await ctx.service.reconcile();
  const after = ctx.runs.get('run-gate')!;
  assert.notEqual(after.park!.phase, 'restored', 'reconcile does not settle it either');
  assert.equal(needsGateParkRestore(after), true);
  assert.equal(isGateParkInFlightOrFreed(after), true, 'the consumption fence holds');
});

test('a restore that fails after the rebind reports what is actually on the slot', async () => {
  const ctx = await freedGateParkHarness();
  ctx.deps.startResource = async () => ({ ok: false, detail: 'boot hook exploded' });

  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, false);

  const after = ctx.runs.get('run-gate')!;
  // `slotFreedAt` survives the whole restore as the obligation marker, so
  // reading it alone kept reporting the record's PRE-FREE observations for a
  // slot the run is sitting in again.
  assert.equal(after.park!.phase, 'partial');
  assert.ok(after.park!.slotReboundAt);
  const resource = after.park!.residuals.resources[0];
  assert.equal(
    resource?.detail,
    'observed running',
    `residuals came from the record, not the slot: ${JSON.stringify(after.park!.residuals)}`,
  );
});

test('the reconciler leaves a mid-restore record alone instead of calling it parked', async () => {
  const ctx = await freedGateParkHarness();
  const parked = ctx.runs.get('run-gate')!;
  // A restore that re-bound the slot and is still working through its stages.
  // The freed marker is still set — it is the obligation — and reading it as
  // "this run is parked" re-phased the record on the next tick, self-confirmed
  // by the very field that made it look freed.
  parked.park = {
    ...parked.park!,
    phase: 'resources-restoring',
    slotReboundAt: '2026-08-21T00:00:22.000Z',
    residuals: { runner: 'stopped', resources: [] },
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
  };
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'busy');

  await ctx.service.reconcile();

  assert.notEqual(
    ctx.runs.get('run-gate')!.park!.phase,
    'parked',
    'a record mid-restore is not a parked one',
  );
});

test('a restore whose resume failed after every stage is still retryable', async () => {
  const ctx = await freedGateParkHarness();
  ctx.deps.resumeRun = async () => {
    throw new Error('the engine loop was gone');
  };

  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, false);

  const after = ctx.runs.get('run-gate')!;
  // Every stage landed and the record is still `partial`. Reading the stage
  // list as done ended the obligation, which disabled the retry AND let restart
  // repair drop the marker — leaving nothing on disk to finish it from.
  assert.deepEqual(after.park!.restoreProgress?.completed, [
    'rebind',
    'reattach',
    'reacquire',
    'reload',
  ]);
  assert.equal(after.park!.phase, 'partial');
  assert.equal(needsGateParkRestore(after), true);
  assert.equal(isGateParkInFlightOrFreed(after), true);

  await ctx.service.reconcile();
  assert.equal(ctx.restoreSlotJournals.size, 1, 'the marker survives until the record settles');
});

test('a worker that was already back is recorded as adopted, not as an acknowledged reload', async () => {
  const ctx = await freedGateParkHarness();
  // The retry shape: a previous attempt's reload landed, so nothing is
  // relaunched here and no turn is delivered. The proof is the live-binding
  // check, and a consumer must be able to tell that from an acknowledged prompt.
  ctx.runnerStates.set('run-gate', 'running');

  const restored = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  const proof = ctx.runs.get('run-gate')!.park!.recoveryProof;
  assert.equal(proof?.acknowledgement.kind, 'adopted');
  assert.equal(proof?.acknowledgement.turnToken, undefined, 'an adopted worker started no turn');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('reload-runner:')),
    false,
    'nothing was relaunched',
  );
  // Adoption still satisfies consumption: the question is whether this run's
  // worker is back on its persisted session, not who relaunched it.
  assert.equal(restored.ok === true && restored.reloadedSessionId, 'session-run-gate');
});

test('a restoration with no acknowledged reload is reported as a refusal, not a success', async () => {
  const ctx = await freedGateParkHarness();
  const parked = ctx.runs.get('run-gate')!;
  // The shape a reload that started the worker and lost its acknowledgement
  // leaves behind, or that an older record carries: settled, occupied, running
  // — and with nothing that says the worker confirmed it came back.
  parked.park = { ...parked.park!, phase: 'restored', recoveryProof: undefined };

  const result = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, 'RESTORE_RUNNER_RELOAD_FAILED');
  assert.match(result.ok === false ? result.reason : '', /no acknowledged runner session reload/);
});

test('a restore that re-bound the slot before stages were tracked still takes the freed path', async () => {
  const ctx = await freedGateParkHarness();
  const parked = ctx.runs.get('run-gate')!;
  // The record an earlier gateway left behind: it cleared the freed marker at
  // its first stage, so the disposition plus the rebind are the only things
  // still saying the slot was ever freed. Reading `slotFreedAt` alone sends the
  // retry down the retained path, onto the pane a successor destroyed.
  parked.park = {
    ...parked.park!,
    phase: 'partial',
    slotFreedAt: undefined,
    slotReboundAt: '2026-08-21T00:00:22.000Z',
    restoreProgress: undefined,
  };
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'busy');
  ctx.deps.inspectRecoveryHandle = async () => {
    throw new Error('RECOVERY_HANDLE_STALE: the recorded pane is gone');
  };

  const { entry } = await previewFreedRestore(ctx);

  assert.equal(entry.eligibility.eligible, true, JSON.stringify(entry.eligibility));
  assert.equal(entry.eligibility.code, 'ELIGIBLE_FREED_SLOT_RESTORE');
});

test('a gate restore queued behind a completed one reports the completed restoration', async () => {
  const ctx = await freedGateParkHarness();
  // The concurrent shape: another caller's restore serialized first and
  // finished. Throwing "no park record" here reports a failure for work that
  // succeeded, and the operator's gate answer is lost to a race they cannot see.
  assert.equal((await ctx.service.restoreForGateResolution('run-gate')).ok, true);

  const queued = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(queued.ok, true);
  assert.equal(queued.ok === true && queued.reloadedSessionId, 'session-run-gate');
  assert.equal(queued.ok === true && queued.slotId, 'slot-a');
  // And it leaves no mark: stamping a refusal on a record that restored
  // successfully tells every later reader the run has a problem it does not.
  assert.equal(ctx.runs.get('run-gate')!.park!.restoreRefusal, undefined);
  assert.equal(ctx.runs.get('run-gate')!.park!.phase, 'restored');
});

test('adoption evidence is the CURRENT slot binding, never a historical pane', async () => {
  const ctx = await freedGateParkHarness();
  await ctx.service.restoreForGateResolution('run-gate');

  // Before the rebind the slot belongs to nobody, and a live worker on a slot
  // nobody owns is an orphan — not this run's to adopt however well its session
  // id matches. So the read-only inspection is given no evidence at all.
  assert.ok(
    ctx.calls.includes('inspect-park-host:run-gate:slot-a:slot-a:no-ownership'),
    ctx.calls.filter((call) => call.startsWith('inspect-park-host:')).join('\n'),
  );
  // After the rebind the row names this run, which is what makes its recorded
  // panes adoptable.
  assert.ok(
    ctx.calls.some((call) => call.startsWith('rehost-park-target:run-gate:%')),
    ctx.calls.filter((call) => call.startsWith('rehost-park-target:')).join('\n'),
  );
});

test('a live worker on a slot a rival owns is never adoptable', async () => {
  const ctx = await freedGateParkHarness();
  ctx.slotOwners.set('slot-a', 'run-successor');
  ctx.slotLifecycles.set('slot-a', 'busy');

  await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(
    ctx.calls.some((call) => call.startsWith('inspect-park-host:run-gate:%')),
    false,
    'a slot someone else owns authorizes nothing',
  );
});

test('a completed restore stops the run reporting itself as parked', async () => {
  const ctx = await freedGateParkHarness();
  const parked = ctx.runs.get('run-gate')!;
  parked.resourcePosture = {
    posture: 'parked',
    policySource: 'gate-choice',
    gateChoice: 'free-slot',
    capabilities: [],
    workerRetained: false,
    updatedAt: '2026-08-21T00:00:00.000Z',
  };

  const restored = await ctx.service.restoreForGateResolution('run-gate');
  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));

  // The posture records the policy that was applied, not where the run is now.
  // Left alone it reads `parked` with a dead worker for a run sitting live at
  // its gate — and the reconciler then treats a fresh `free-slot` as a no-op.
  assert.ok(ctx.calls.includes('posture-restored:run-gate'));
  assert.equal(ctx.runs.get('run-gate')!.resourcePosture?.posture, 'operator-wait');
  assert.equal(ctx.runs.get('run-gate')!.resourcePosture?.workerRetained, true);
});

test('gate resolution restores the run and reports the session it reloaded', async () => {
  const ctx = await freedGateParkHarness();

  const restored = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  assert.equal(restored.ok === true && restored.slotId, 'slot-a');
  assert.equal(restored.ok === true && restored.reloadedSessionId, 'session-run-gate');
  // The gate loop was still alive, so the operator is answering the same gate.
  assert.equal(restored.ok === true && restored.gateReplayed, false);
  assert.equal(restored.ok === true && restored.restoredGeneration, 3);
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'restored');
  assert.equal(after.park!.restoreRefusal, undefined);
  assert.equal(isGateParkInFlightOrFreed(after), false);
});

test('gate resolution reports a replay when the parked gate loop had exited', async () => {
  const ctx = await freedGateParkHarness();
  // Resolution raced the park: the ready-gate fence threw, so the gate step was
  // marked done and the loop exited. Nothing is waiting on the old decision.
  const run = ctx.runs.get('run-gate')!;
  run.steps = run.steps.map((step) =>
    step.name === 'human-gate' ? { ...step, status: 'done' as const } : step,
  );

  const restored = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  assert.equal(restored.ok === true && restored.gateReplayed, true);
  assert.ok(ctx.calls.includes('replay-gate:run-gate:human-gate'));
  // The replay takes ownership, so the generation MUST advance here.
  assert.equal(ctx.runs.get('run-gate')!.engineState?.generation, 4);
});

test('a refused gate-resolution restore records the reason and leaves the record parked', async () => {
  const ctx = await freedGateParkHarness();
  ctx.deps.claimSlotOwnership = async () => false;

  const refused = await ctx.service.restoreForGateResolution('run-gate');

  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.code, 'RESTORE_PARTIAL');
  const after = ctx.runs.get('run-gate')!;
  assert.ok(after.park!.restoreRefusal, 'the reason is durable on the record');
  // The claim never landed, so the run is still freed and still fenced.
  assert.ok(after.park!.slotFreedAt);
  assert.equal(isGateParkInFlightOrFreed(after), true);
});

test('restart reconciliation keeps a freed-slot gate park parked without a paused run status', async () => {
  const run = gateHeldRun('run-gate', 'slot-a');
  run.park = {
    ...parkedRecord(run.id, 'slot-a'),
    mode: 'release',
    phase: 'resources-stopping',
    slotDisposition: 'freed',
    slotFreedAt: '2026-08-21T00:00:10.000Z',
    prePauseStatus: 'human-gating',
    recoveryHandle: recoveryHandle(run.id, 'slot-a'),
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [
        {
          resourceId: 'browser-cdp',
          label: 'browser-cdp',
          type: 'browser',
          observedStatus: 'running',
          phase: 'stopped',
          capabilityLeaseIds: [],
        },
      ],
      capabilityLeases: [],
    },
    residuals: { runner: 'stopped', resources: [{ resourceId: 'browser-cdp', state: 'stopped' }] },
  };
  const ctx = harness([run]);
  ctx.slotOwners.set('slot-a', null);
  ctx.runnerStates.set('run-gate', 'stopped');

  const result = await ctx.service.reconcile();

  assert.deepEqual(result, { reconciled: 1, partial: 0 });
  assert.equal(ctx.runs.get('run-gate')!.park?.phase, 'parked');
  assert.equal(ctx.runs.get('run-gate')!.status, 'human-gating');
  assert.equal(ctx.slotOwners.get('slot-a'), null);
});

// ─── Round 2: workspace preservation and the journalled free transition ───

test('a gate park refuses when uncommitted work exceeds WIP snapshot limits or sits on a detached HEAD', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  ctx.workspaces.set('slot-a', {
    branch: 'work/run-gate',
    headSha: 'sha-run-gate',
    dirtyPaths: [' M src/app.ts', '?? huge.bin'],
    wipRefusalReason:
      "working tree uncommitted changes exceed WIP snapshot limit (tripped at 'huge.bin')",
  });

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  const entry = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(entry.eligibility.eligible, false);
  assert.equal(entry.eligibility.code, 'WORKSPACE_NOT_PRESERVABLE');
  assert.match(entry.eligibility.reason, /huge\.bin/);
  // Fail closed: nothing was detached and the runner was never stopped.
  assert.equal(
    ctx.calls.some((call) => call.startsWith('detach-workspace:')),
    false,
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-runner:')),
    false,
  );
});

test('a gate park detaches the parked branch before it releases the slot', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const record = ctx.runs.get('run-gate')!.park!;
  assert.deepEqual(record.preservedWorkspace, {
    branch: 'work/run-gate',
    headSha: 'sha-run-gate',
    detachedAt: record.preservedWorkspace!.detachedAt,
  });
  // The branch is out of the working tree, so the next occupant's prepare
  // resets a detached HEAD instead of moving `work/run-gate`.
  assert.equal(ctx.workspaces.get('slot-a')!.branch, null);
  const detachIndex = ctx.calls.indexOf('detach-workspace:slot-a:work/run-gate');
  const freeIndex = ctx.calls.findIndex((call) => call.startsWith('free-slot:'));
  assert.ok(detachIndex >= 0, 'the parked branch was detached');
  assert.ok(detachIndex < freeIndex, 'the detach lands before slot ownership is released');
});

test('a gate park that cannot detach the parked branch never releases the slot', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // The tree went dirty between the preview and the detach.
  const stopResource = ctx.deps.stopResource;
  ctx.deps.stopResource = async (slotId, resourceId) => {
    ctx.workspaces.set('slot-a', {
      branch: 'work/run-gate',
      headSha: 'sha-run-gate',
      dirtyPaths: [' M src/late.ts'],
    });
    return stopResource(slotId, resourceId);
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'partial');
  assert.equal(record.slotFreedAt, undefined);
  assert.ok(record.errors.some((error) => error.action === 'workspace.detach'));
  // The slot still belongs to the parked run, so nothing can prepare over it.
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('free-slot:')),
    false,
  );
});

test('the free transition is journalled around the slot release and cleared after it', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const writeIndex = ctx.calls.findIndex((call) => call.startsWith('free-journal-write:'));
  const freeIndex = ctx.calls.findIndex((call) => call.startsWith('free-slot:'));
  const deleteIndex = ctx.calls.findIndex((call) => call.startsWith('free-journal-delete:'));
  assert.ok(writeIndex >= 0 && writeIndex < freeIndex, 'intent is durable before the release');
  assert.ok(freeIndex < deleteIndex, 'the journal outlives the release it covers');
  assert.equal(ctx.freeSlotJournals.size, 0, 'a completed transition leaves no journal');
});

test('recovery finishes a free transition whose slotFreedAt write was lost', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // Crash window: the slot release landed, the `slotFreedAt` write did not, and
  // the journal survived. Dispatch has already handed the slot to another run.
  const freeSlotOwnership = ctx.deps.freeSlotOwnership;
  ctx.deps.freeSlotOwnership = async (key) => {
    await freeSlotOwnership(key);
    throw new Error('crashed before slotFreedAt was persisted');
  };
  await ctx.service
    .execute({
      machine: 'machine-a',
      mode: 'release',
      previewId: preview.previewId,
      reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    })
    .catch(() => undefined);
  ctx.deps.freeSlotOwnership = freeSlotOwnership;
  const crashed = ctx.runs.get('run-gate')!.park!;
  assert.equal(crashed.slotFreedAt, undefined, 'the crash left the record unfreed');
  assert.equal(ctx.freeSlotJournals.size, 1, 'the journal survived the crash');
  ctx.slotOwners.set('slot-a', 'run-successor');
  ctx.runnerStates.set('run-gate', 'stopped');

  await ctx.service.reconcile();

  const repaired = ctx.runs.get('run-gate')!.park!;
  assert.ok(repaired.slotFreedAt, 'recovery settled the interrupted free transition');
  assert.equal(repaired.phase, 'parked');
  // The successor keeps the slot; the parked record keeps its binding.
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.equal(repaired.slotId, 'slot-a');
  assert.equal(ctx.runs.get('run-gate')!.slotId, 'slot-a');
  assert.equal(ctx.freeSlotJournals.size, 0, 'the settled journal is cleared');
});

test('a freed record reports its own recorded residuals, not the successor providers', async () => {
  const run = gateHeldRun('run-gate', 'slot-a');
  run.park = {
    ...parkedRecord(run.id, 'slot-a'),
    mode: 'release',
    phase: 'resources-stopping',
    slotDisposition: 'freed',
    slotFreedAt: '2026-08-21T00:00:10.000Z',
    prePauseStatus: 'human-gating',
    recoveryHandle: recoveryHandle(run.id, 'slot-a'),
    resourceManifest: {
      capturedAt: '2026-08-21T00:00:00.000Z',
      resources: [
        {
          resourceId: 'browser-cdp',
          label: 'browser-cdp',
          type: 'browser',
          observedStatus: 'running',
          phase: 'stopped',
          capabilityLeaseIds: [],
        },
      ],
      capabilityLeases: [],
    },
    residuals: { runner: 'stopped', resources: [{ resourceId: 'browser-cdp', state: 'stopped' }] },
  };
  const ctx = harness([run]);
  ctx.slotOwners.set('slot-a', 'run-successor');
  // The successor booted the same provider on the slot it now owns, and its
  // runner is live. Probing the slot would read both as the parked run's.
  ctx.runnerStates.set('run-gate', 'running');

  await ctx.service.reconcile();

  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'parked', 'the successor providers did not reopen the parked record');
  assert.equal(record.residuals.runner, 'stopped');
  assert.deepEqual(record.residuals.resources, [
    {
      resourceId: 'browser-cdp',
      state: 'stopped',
      detail: 'observed before the slot was freed',
    },
  ]);
  // Nothing on the successor's slot was probed for this record.
  assert.equal(
    ctx.calls.some((call) => call === 'observe:slot-a'),
    false,
  );
});

test('a park that detached the branch is never discarded as zero-effect', async () => {
  const run = gateHeldRun('run-gate', 'slot-a');
  run.park = {
    ...parkedRecord(run.id, 'slot-a'),
    mode: 'release',
    phase: 'partial',
    slotDisposition: 'freed',
    prePauseStatus: 'human-gating',
    preservedWorkspace: {
      branch: 'work/run-gate',
      headSha: 'sha-run-gate',
      detachedAt: '2026-08-21T00:00:09.000Z',
    },
    recoveryHandle: recoveryHandle(run.id, 'slot-a'),
    residuals: { runner: 'running', resources: [] },
  };
  const ctx = harness([run]);

  await ctx.service.reconcile();

  // A gate park preserves the run status, so the status check says nothing.
  // The detached branch is the effect that must keep the record alive — losing
  // it would leave a detached HEAD with no note of which branch to restore.
  const record = ctx.runs.get('run-gate')!.park;
  assert.ok(record, 'the record survived reconciliation');
  assert.equal(record!.preservedWorkspace?.branch, 'work/run-gate');
});

test('the detach timestamp records the fact, so a re-drive does not detach twice', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const record = ctx.runs.get('run-gate')!.park!;
  assert.ok(record.preservedWorkspace?.detachedAt, 'the landed detach is recorded');
  const detachCalls = ctx.calls.filter((call) => call.startsWith('detach-workspace:')).length;
  assert.equal(detachCalls, 1);

  // Re-driving the settled transition is a no-op on the working tree.
  await ctx.service.reconcile();
  assert.equal(
    ctx.calls.filter((call) => call.startsWith('detach-workspace:')).length,
    detachCalls,
  );
});

// ─── ADR-054 free-slot: a park that changes nothing must not strand the run ───

test('a park that failed before touching the slot stays fenced but becomes restorable', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // The worker is live during preview and only stops later, so the tree can go
  // dirty in between. The detach then refuses and nothing at all has landed.
  const stopResource = ctx.deps.stopResource;
  ctx.deps.stopResource = async (slotId, resourceId) => {
    ctx.workspaces.set('slot-a', {
      branch: 'work/run-gate',
      headSha: 'sha-run-gate',
      dirtyPaths: [' M src/late.ts'],
    });
    return stopResource(slotId, resourceId);
  };
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const parked = ctx.runs.get('run-gate')!;
  assert.equal(parked.park!.phase, 'partial');
  assert.equal(parked.park!.slotFreedAt, undefined);
  assert.equal(parked.park!.preservedWorkspace?.detachedAt, undefined);
  // The failure is on the record, so the operator can see why.
  assert.ok(parked.park!.errors.some((error) => error.action === 'workspace.detach'));

  // The park stops the runner BEFORE it touches the slot, so by the time the
  // detach refused the worker was already dead. The fence therefore stays up:
  // answering a publication gate with a stopped worker is the silent version of
  // the strand this contract exists to prevent.
  assert.equal(parked.park!.residuals.runner, 'stopped');
  assert.equal(isGateParkInFlightOrFreed(parked), true);

  // Restore is the exit, and it must be admitted. A gate park preserves the
  // run's status by design, so the ordinary `paused` precondition would refuse
  // every one of them and leave cancellation as the only way out.
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const verdict = restorePreview.runs[0]?.eligibility;
  assert.equal(verdict?.eligible, true, JSON.stringify(verdict));
  assert.notEqual(verdict?.code, 'RUN_NOT_PAUSED', 'a gate park never sets paused');
});

test('a detach that landed is rolled back when the release fails, so the run is not stranded', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // The detach succeeds; a rival fences the row so the ownership CAS refuses.
  ctx.deps.freeSlotOwnership = async ({ slotId, runId }) => {
    ctx.calls.push(`free-slot:${slotId}:${runId}`);
    return false;
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const parked = ctx.runs.get('run-gate')!;
  assert.equal(parked.park!.phase, 'partial');
  assert.equal(parked.park!.slotFreedAt, undefined);
  // The branch went back into the working tree at the tip it was detached from.
  assert.ok(ctx.calls.includes('reattach-workspace:slot-a:work/run-gate'));
  assert.equal(ctx.workspaces.get('slot-a')?.branch, 'work/run-gate');
  assert.equal(parked.park!.preservedWorkspace?.detachedAt, undefined);
  // The workspace is back, but the runner the park stopped is still stopped, so
  // the run stays fenced until a restore reloads it.
  assert.equal(isGateParkInFlightOrFreed(parked), true);
  // The write-ahead marker is gone, so the next reconcile cannot re-drive this
  // abandoned transition and free the slot of a run that has since resumed.
  assert.equal(ctx.freeSlotJournals.size, 0, 'the abandoned intent is durably dropped');
});

test('a detach that cannot be rolled back keeps the fence up rather than lying', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async () => false;
  ctx.deps.reattachParkedWorkspace = async () => {
    throw new Error('branch moved under us');
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const parked = ctx.runs.get('run-gate')!;
  assert.ok(parked.park!.preservedWorkspace?.detachedAt);
  assert.ok(parked.park!.errors.some((error) => error.action === 'workspace.reattach'));
  // One real effect is still outstanding, so the run stays fenced.
  assert.equal(isGateParkInFlightOrFreed(parked), true);
});

test('recovery concludes a release landed only when the slot row proves it', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // Crash shape: the detach landed and the release did not, and the row is
  // fenced mid-teardown — still ours, so the CAS refuses for a reason that is
  // NOT a completed release.
  ctx.deps.freeSlotOwnership = async () => false;
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  // Re-arm the journal and put the record back mid-transition.
  await ctx.deps.writeIntentJournal(
    'free-slot',
    [{ ...ctx.runs.get('run-gate')!.park!, phase: 'parked' }],
    'run-gate',
  );
  ctx.runs.get('run-gate')!.park = {
    ...ctx.runs.get('run-gate')!.park!,
    // An UNSETTLED phase, so reconcile actually re-observes this record.
    phase: 'resources-stopping',
    slotFreedAt: undefined,
  };
  ctx.slotOwners.set('slot-a', 'run-gate');
  ctx.slotLifecycles.set('slot-a', 'busy');

  await ctx.service.reconcile();

  // The row still names this run, so "not ours" was never true: concluding
  // freed here would publish a release that never happened.
  assert.equal(ctx.runs.get('run-gate')!.park!.slotFreedAt, undefined);
  assert.equal(ctx.runs.get('run-gate')!.park!.phase, 'partial');
});

test('recovery finishes the transition when the row shows a rival already owns the slot', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async () => false;
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  await ctx.deps.writeIntentJournal(
    'free-slot',
    [{ ...ctx.runs.get('run-gate')!.park!, phase: 'parked' }],
    'run-gate',
  );
  ctx.runs.get('run-gate')!.park = {
    ...ctx.runs.get('run-gate')!.park!,
    // An UNSETTLED phase, so reconcile actually re-observes this record.
    phase: 'resources-stopping',
    slotFreedAt: undefined,
  };
  // The release DID land before the crash and dispatch handed the slot on.
  ctx.slotOwners.set('slot-a', 'successor-run');
  ctx.slotLifecycles.set('slot-a', 'busy');

  await ctx.service.reconcile();

  assert.ok(ctx.runs.get('run-gate')!.park!.slotFreedAt);
});

test('a park stops rather than freeing a slot whose run went terminal underneath it', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // A cancel racing the park terminalizes the run while resources stop. Cancel
  // owns the slot cleanup from here; two writers on one slot row is the bug.
  const stopResource = ctx.deps.stopResource;
  ctx.deps.stopResource = async (slotId, resourceId) => {
    ctx.runs.get('run-gate')!.status = 'cancelled';
    return stopResource(slotId, resourceId);
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  assert.equal(ctx.runs.get('run-gate')!.park!.slotFreedAt, undefined);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('detach-workspace:')),
    false,
    'a terminal run must not have its workspace detached',
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('free-slot:')),
    false,
  );
});

test('one batch member completing does not erase a failed sibling pending repair', async () => {
  const ctx = harness([gateHeldRun('run-a', 'slot-a'), gateHeldRun('run-b', 'slot-b')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-a', 'run-b'] },
  });
  // run-a CRASHES mid-transition, so its write-ahead marker must survive for the
  // next reconcile; run-b completes and deletes its own. Both share one
  // operationId, which is exactly why an unscoped journal file cannot hold both:
  // run-b's cleanup would take run-a's pending repair with it.
  ctx.deps.freeSlotOwnership = async ({ slotId, runId }) => {
    ctx.calls.push(`free-slot:${slotId}:${runId}`);
    if (runId === 'run-a') throw new Error('crashed before slotFreedAt was persisted');
    ctx.slotOwners.set(slotId, null);
    return true;
  };

  await ctx.service
    .execute({
      machine: 'machine-a',
      mode: 'release',
      previewId: preview.previewId,
      reviewedTargets: [
        { runId: 'run-a', generation: 3 },
        { runId: 'run-b', generation: 3 },
      ],
    })
    .catch(() => undefined);

  assert.equal(ctx.runs.get('run-b')!.park!.slotFreedAt !== undefined, true);
  assert.equal(ctx.runs.get('run-a')!.park!.slotFreedAt, undefined);
  // run-b's completion deletes ITS journal. run-a's unfinished intent must
  // survive, or the crash window it covers is silently lost.
  assert.equal(
    [...ctx.freeSlotJournals].some((key) => key.endsWith(':run-a')),
    true,
    'the failed member keeps its own pending repair',
  );
  assert.equal(
    [...ctx.freeSlotJournals].some((key) => key.endsWith(':run-b')),
    false,
    'the completed member cleans up only its own intent',
  );
});

test('rollback refuses to touch a checkout a successor already owns', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // The release is refused because a rival already claimed the row. Reattaching
  // would run `git checkout <our branch>` inside the successor's working tree,
  // on top of whatever their prepare just laid down.
  ctx.deps.freeSlotOwnership = async ({ slotId, runId }) => {
    ctx.calls.push(`free-slot:${slotId}:${runId}`);
    ctx.slotOwners.set(slotId, 'run-successor');
    return false;
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  assert.equal(
    ctx.calls.some((call) => call.startsWith('reattach-workspace:')),
    false,
    'a slot owned by someone else is not ours to check out',
  );
  const parked = ctx.runs.get('run-gate')!.park!;
  assert.ok(parked.errors.some((error) => error.action === 'workspace.reattach'));
  // The detach is still on the record, so the fence stays up and the outstanding
  // effect is visible rather than silently assumed reversed.
  assert.ok(parked.preservedWorkspace?.detachedAt);
  assert.equal(isGateParkInFlightOrFreed(ctx.runs.get('run-gate')!), true);
});

test('rollback refuses when the workspace moved off the commit the park detached', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async ({ slotId, runId }) => {
    ctx.calls.push(`free-slot:${slotId}:${runId}`);
    // Ownership is still ours, but another writer moved the tree.
    ctx.workspaces.set('slot-a', {
      branch: null,
      headSha: 'sha-someone-else',
      dirtyPaths: [],
    });
    return false;
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  assert.equal(
    ctx.calls.some((call) => call.startsWith('reattach-workspace:')),
    false,
    'a checkout onto an unknown tip would be guessing whose work is on top',
  );
  const parked = ctx.runs.get('run-gate')!.park!;
  assert.ok(
    parked.errors.some(
      (error) => error.action === 'workspace.reattach' && /moved to/.test(error.message ?? ''),
    ),
  );
});

test('a fenced partial gate park restores end to end and its gate is answerable again', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // The tree goes dirty between preview and detach, so the park refuses after
  // it has already stopped the worker. This is the state restore is the
  // advertised exit from.
  const stopResource = ctx.deps.stopResource;
  ctx.deps.stopResource = async (slotId, resourceId) => {
    ctx.workspaces.set('slot-a', {
      branch: 'work/run-gate',
      headSha: 'sha-run-gate',
      dirtyPaths: [' M src/late.ts'],
    });
    return stopResource(slotId, resourceId);
  };
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  ctx.deps.stopResource = stopResource;

  const fenced = ctx.runs.get('run-gate')!;
  assert.equal(fenced.park!.phase, 'partial');
  assert.equal(fenced.status, 'human-gating', 'a gate park never moves the run to paused');
  assert.equal(isGateParkInFlightOrFreed(fenced), true, 'fenced while the worker is stopped');

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  assert.equal(
    restorePreview.runs[0]?.eligibility.eligible,
    true,
    JSON.stringify(restorePreview.runs[0]?.eligibility),
  );

  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'gate-park-restore',
  });

  // Before this branch existed the restore reloaded the worker and THEN threw
  // at run.resume, reporting not-ok for a restore that had actually happened.
  assert.equal(restored.ok, true, JSON.stringify(restored.records?.[0]?.errors ?? []));
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'restored');
  assert.equal(after.status, 'human-gating', 'the gate status the park preserved survives restore');
  assert.equal(ctx.runnerStates.get('run-gate'), 'running', 'the worker came back');
  // The whole point: the operator can answer the gate again.
  assert.equal(isGateParkInFlightOrFreed(after), false);
  // Nothing was re-driven — the gate loop was never cancelled, so a generation
  // bump would only have made a live loop bail.
  assert.equal(after.engineState?.generation, 3);
});

test('restore refuses to report success while the parked branch is still detached', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // Release refused AND the rollback fails, so the park settles partial with
  // the branch still out of the working tree.
  ctx.deps.freeSlotOwnership = async () => false;
  ctx.deps.reattachParkedWorkspace = async () => {
    throw new Error('branch moved under us');
  };
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  assert.ok(ctx.runs.get('run-gate')!.park!.preservedWorkspace?.detachedAt);

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'gate-park-restore-detached',
  });

  // Reporting ok here would tell the operator the run is back while its
  // workspace has no branch checked out.
  assert.equal(restored.ok, false);
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'partial');
  assert.ok(after.park!.errors.some((error) => error.action === 'workspace.reattach'));
  // The detach is still outstanding, so the fence stays up.
  assert.ok(after.park!.preservedWorkspace?.detachedAt);
  assert.equal(isGateParkInFlightOrFreed(after), true);
});

test('restore retries the reattach and completes once the branch is back', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async () => false;
  const reattach = ctx.deps.reattachParkedWorkspace;
  let attempts = 0;
  ctx.deps.reattachParkedWorkspace = async (run, workspace) => {
    attempts += 1;
    // Fails during the park's own rollback, succeeds when restore retries it.
    if (attempts === 1) throw new Error('transient checkout failure');
    return reattach(run, workspace);
  };
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  assert.ok(ctx.runs.get('run-gate')!.park!.preservedWorkspace?.detachedAt);

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'gate-park-restore-retry',
  });

  assert.equal(restored.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'restored');
  assert.equal(after.park!.preservedWorkspace?.detachedAt, undefined);
  assert.equal(ctx.workspaces.get('slot-a')?.branch, 'work/run-gate');
  assert.equal(isGateParkInFlightOrFreed(after), false);
});

test('a reattach failure leaves the generation untouched, so the restore can be retried', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async () => false;
  let allowReattach = false;
  ctx.deps.reattachParkedWorkspace = async () => {
    if (!allowReattach) throw new Error('checkout busy');
  };
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });
  assert.ok(ctx.runs.get('run-gate')!.park!.preservedWorkspace?.detachedAt);

  // First restore: the reattach still fails. It must fail BEFORE anything that
  // advances the generation, or the record is left describing a generation that
  // no longer exists and every later preview rejects GENERATION_CHANGED.
  const firstPreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const firstAttempt = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: firstPreview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'restore-attempt-1',
  });
  assert.equal(firstAttempt.ok, false);
  const afterFailure = ctx.runs.get('run-gate')!;
  assert.equal(afterFailure.park!.phase, 'partial');
  assert.equal(
    afterFailure.park!.generation,
    afterFailure.engineState?.generation ?? 3,
    'the record must still describe the run generation that exists',
  );

  // Second restore once the checkout problem clears: it must be admitted.
  allowReattach = true;
  ctx.deps.reattachParkedWorkspace = async (run, workspace) => {
    const current = ctx.workspaces.get(run.slotId!)!;
    ctx.workspaces.set(run.slotId!, { ...current, branch: workspace.branch });
  };
  const retryPreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  assert.notEqual(
    retryPreview.runs[0]?.eligibility.code,
    'GENERATION_CHANGED',
    'a failed restore must not make the record permanently unretryable',
  );
  const retry = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: retryPreview.previewId,
    reviewedTargets: [
      { runId: 'run-gate', generation: ctx.runs.get('run-gate')!.engineState?.generation ?? 3 },
    ],
    operationId: 'restore-attempt-2',
  });
  assert.equal(retry.ok, true, JSON.stringify(ctx.runs.get('run-gate')!.park!.errors));
  assert.equal(ctx.runs.get('run-gate')!.park!.phase, 'restored');
});

test('a replay that advances the generation then fails still leaves the record retryable', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async () => false;
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  // The resume advances the generation (as a gate replay does) and then fails
  // its acknowledgement check. This is the one failure path that can follow an
  // advance, since the reattach is verified before the resume.
  ctx.deps.resumeRun = async (runId) => {
    const run = ctx.runs.get(runId)!;
    run.engineState = { ...run.engineState, generation: 9 };
    throw new Error('acknowledgement did not match');
  };

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const attempt = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'restore-advance-then-fail',
  });

  assert.equal(attempt.ok, false);
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'partial');
  // Left at the pre-replay generation, the preview would reject
  // GENERATION_CHANGED and the record could never be retried.
  assert.equal(after.park!.generation, 9);
  const retryPreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  assert.notEqual(retryPreview.runs[0]?.eligibility.code, 'GENERATION_CHANGED');
});

test('a persistence failure after a replay still leaves the record retryable', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  ctx.deps.freeSlotOwnership = async () => false;
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  // The resume replays the gate, which takes ownership and ADVANCES the run
  // generation. It succeeds.
  ctx.deps.resumeRun = async (runId) => {
    const run = ctx.runs.get(runId)!;
    const previousGeneration = run.engineState?.generation ?? 0;
    run.engineState = { ...run.engineState, generation: 9 };
    return {
      run,
      previousGeneration,
      generation: 9,
      stepName: run.park!.prePauseCurrentStep!.name,
      status: run.status,
      acknowledgedAt: '2026-08-21T00:00:31.000Z',
      gateParkReplayed: true as const,
    };
  };
  // Then the settle's own persistence throws. This is OUTSIDE the resume's
  // catch, so it escapes restoreOne and lands in settleUnexpectedFailure — the
  // path that rebuilds the record from scratch.
  const persistRun = ctx.deps.persistRun;
  ctx.deps.persistRun = async (run, reason) => {
    if (reason === 'machine-pause-restored') throw new Error('disk full');
    return persistRun(run, reason);
  };

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const attempt = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
    operationId: 'restore-persist-fails',
  });

  assert.equal(attempt.ok, false);
  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.park!.phase, 'partial');
  assert.equal(after.engineState?.generation, 9, 'the replay advanced the run');
  // Left at the pre-replay generation, both the restore preview and the execute
  // preflight refuse every retry forever.
  assert.equal(
    after.park!.generation,
    9,
    'the record must describe the generation the run actually has',
  );
  assert.ok(
    after.park!.errors.some((error) => error.code === 'UNEXPECTED_EFFECT_FAILURE'),
    'the failure itself is on the record for the operator to read',
  );

  // And the retry is admitted rather than rejected as changed.
  ctx.deps.persistRun = persistRun;
  const retryPreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  assert.notEqual(retryPreview.runs[0]?.eligibility.code, 'GENERATION_CHANGED');
  assert.equal(
    retryPreview.runs[0]?.eligibility.eligible,
    true,
    JSON.stringify(retryPreview.runs[0]?.eligibility),
  );
});

test('residual observation never throws, so a probe failure cannot erase a settled result', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  // Both probes are unreachable. Residual collection runs on settlement paths,
  // after an operation has already had its effects, so it must report what it
  // could observe rather than throwing and erasing that durable result.
  ctx.deps.runnerRunning = async () => {
    throw new Error('node unreachable');
  };
  ctx.deps.observeResources = async () => {
    throw new Error('node unreachable');
  };
  ctx.runs.get('run-gate')!.park = {
    ...ctx.runs.get('run-gate')!.park!,
    // An UNSETTLED phase, so reconcile actually re-observes this record.
    phase: 'resources-stopping',
    slotFreedAt: undefined,
    recoveryHandle: {
      sessionId: 'session-run-gate',
      sessionPath: '/sessions/run-gate.jsonl',
      runnerId: 'claude',
      target: { session: 'slot-a', window: '0', pane: '0' },
      model: 'sonnet',
      capturedAt: '2026-08-21T00:00:00.000Z',
    } as never,
  };

  // Reconcile observes residuals for every unsettled record on the machine.
  await ctx.service.reconcile();

  const after = ctx.runs.get('run-gate')!.park!;
  // What could not be observed is reported as unknown rather than guessed, and
  // the reconcile completed instead of throwing.
  assert.equal(after.residuals.runner, 'unknown');
  for (const resource of after.residuals.resources) {
    assert.equal(resource.state, 'unknown');
  }
});

test('a pause-path failure never adopts a foreign generation bump', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  // A pause never advances the run generation itself, so a bump seen here is
  // FOREIGN — another actor moved the run while it parked. Adopting it would
  // defeat the GENERATION_CHANGED check for this record's later restore, which
  // is exactly the drift that check exists to catch.
  const persistRun = ctx.deps.persistRun;
  ctx.deps.persistRun = async (run, reason) => {
    if (reason === 'machine-pause-parked') {
      const live = ctx.runs.get(run.id)!;
      live.engineState = { ...live.engineState, generation: 42 };
      throw new Error('disk full');
    }
    return persistRun(run, reason);
  };

  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: 3 }],
  });

  const after = ctx.runs.get('run-gate')!;
  assert.equal(after.engineState?.generation, 42, 'the foreign bump landed on the run');
  assert.equal(
    after.park!.generation,
    3,
    'the record keeps the generation it parked at, so the drift is still visible',
  );
});

/** Catalog status whose single provider declares the affected resources it touches. */
function statusWithAffectedResources(
  runId: string,
  affectedResources: RuntimeCapabilityCatalogEntry['affectedResources'],
  options: { foreignRunId?: string; slotActions?: boolean; leases?: boolean } = {},
): RuntimeCapabilityStatusResult {
  const status = capabilityStatusFor(
    runId,
    options.foreignRunId ? { foreignRunId: options.foreignRunId } : {},
  );
  if (options.slotActions) {
    status.catalog[0]!.actions = {
      acquire: { kind: 'slot-action', actionId: 'browser-start' },
      health: { kind: 'slot-action', actionId: 'browser-health' },
      release: { kind: 'slot-action', actionId: 'browser-stop' },
    };
  }
  status.catalog[0]!.affectedResources = affectedResources;
  if (options.leases === false) status.leases = [];
  return status;
}

test('a slot-action capability that declares its affected resources is eligible to park', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithAffectedResources(
    'run-a',
    [{ resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'stop' }],
    { slotActions: true },
  );
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, true);
  assert.equal(preview.runs[0]?.eligibility.code, 'ELIGIBLE_RELEASE_PAUSE');
  assert.equal(
    preview.runs[0]?.resourceManifest.resources[0]?.releaseEffect,
    'stop',
    'a capability-owned resource is still stopped by parking',
  );
});

test('a running slot-lifecycle resource with no lease is not an unowned capability leak', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithAffectedResources(
    'run-a',
    [{ resourceId: 'browser-cdp', ownership: 'slot-lifecycle', releaseEffect: 'retain' }],
    { leases: false },
  );
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, true);
  assert.equal(preview.runs[0]?.resourceManifest.resources[0]?.releaseEffect, 'retain');
});

test('parking never stops a retained resource and restore verifies it instead of booting it', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithAffectedResources(
    'run-a',
    [{ resourceId: 'browser-cdp', ownership: 'slot-lifecycle', releaseEffect: 'retain' }],
    { leases: false },
  );
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const parked = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retain-park',
  });
  assert.equal(parked.ok, true);
  assert.equal(ctx.runs.get('run-a')!.park?.phase, 'parked');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-resource:')),
    false,
    'a retained resource must survive the park',
  );
  assert.equal(ctx.runs.get('run-a')!.park?.resourceManifest.resources[0]?.phase, 'retained');
  assert.equal(ctx.runs.get('run-a')!.park?.residuals.resources[0]?.state, 'running');

  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retain-restore',
  });
  assert.equal(restored.ok, true);
  assert.equal(ctx.runs.get('run-a')!.park?.phase, 'restored');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
    'restore must verify a retained resource, never boot a second copy of it',
  );
  assert.equal(ctx.runs.get('run-a')!.park?.resourceManifest.resources[0]?.phase, 'restored');
});

test('restore refuses to boot a retained resource that stopped while the run was parked', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithAffectedResources(
    'run-a',
    [{ resourceId: 'browser-cdp', ownership: 'slot-lifecycle', releaseEffect: 'retain' }],
    { leases: false },
  );
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retain-park-lost',
  });
  ctx.deps.observeResources = async () => [{ ...runningResource(), status: 'stopped' }];
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retain-restore-lost',
  });
  assert.equal(restored.ok, false);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
  );
  assert.match(
    ctx.runs.get('run-a')!.park?.resourceManifest.resources[0]?.error ?? '',
    /park never stopped it, so restore will not boot it/,
  );
});

test('a foreign lease on a declared slot-action provider surfaces the foreign holder, not unmapped', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithAffectedResources(
    'run-a',
    [{ resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'stop' }],
    { slotActions: true, foreignRunId: 'run-foreign' },
  );
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.deepEqual(preview.runs[0]?.eligibility, {
    eligible: false,
    code: 'CAPABILITY_FOREIGN_HOLDER',
    reason: "resource 'browser-cdp' is held by run-foreign/browser-cdp",
  });
});

/**
 * Two providers claiming one resource: a `slot-lifecycle` one the run holds a
 * lease on, and a `capability` one it does not. Codex's reproduction for the
 * ownership-widening defect.
 */
function statusWithTwoClaimants(
  runId: string,
  options: {
    lifecycleLeased?: boolean;
    capabilityLeased?: boolean;
    lifecycleEffect?: 'stop' | 'retain';
    capabilityEffect?: 'stop' | 'retain';
  } = {},
): RuntimeCapabilityStatusResult {
  const status = capabilityStatusFor(runId);
  const capabilityEntry = structuredClone(status.catalog[0]!);
  const lifecycleEntry = structuredClone(status.catalog[0]!);
  lifecycleEntry.id = 'sandbox-gateway-ui';
  lifecycleEntry.label = 'Gateway';
  lifecycleEntry.provenance = { ...lifecycleEntry.provenance, providerId: 'sandbox-gateway-ui' };
  lifecycleEntry.affectedResources = [
    {
      resourceId: 'browser-cdp',
      ownership: 'slot-lifecycle',
      releaseEffect: options.lifecycleEffect ?? 'retain',
    },
  ];
  capabilityEntry.affectedResources = [
    {
      resourceId: 'browser-cdp',
      ownership: 'capability',
      releaseEffect: options.capabilityEffect ?? 'stop',
    },
  ];
  status.catalog = [capabilityEntry, lifecycleEntry];
  const template = status.leases[0]!;
  status.leases = [
    ...(options.capabilityLeased ? [structuredClone(template)] : []),
    ...(options.lifecycleLeased
      ? [
          {
            ...structuredClone(template),
            id: 'lease-gateway',
            capabilityId: 'sandbox-gateway-ui',
            provenance: { ...template.provenance, providerId: 'sandbox-gateway-ui' },
          },
        ]
      : []),
  ];
  status.proofPlans[runId] = {
    version: 1,
    slotId: 'slot-a',
    ownerRunId: runId,
    createdAt: '2026-08-21T00:00:00.000Z',
    requirements: [
      { capabilityId: 'browser-cdp', reason: 'visual proof', mode: 'visual' },
      { capabilityId: 'sandbox-gateway-ui', reason: 'control plane', mode: 'state' },
    ],
  };
  return status;
}

test('a lease on a slot-lifecycle claimant does not satisfy another provider capability claim', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithTwoClaimants('run-a', {
    lifecycleLeased: true,
    capabilityLeased: false,
    // Both agree the resource is stopped on release, so only ownership is under test.
    lifecycleEffect: 'stop',
  });
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, false);
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_RESOURCE_UNOWNED');
  assert.match(preview.runs[0]?.eligibility.reason ?? '', /browser-cdp/);
});

test('a lease on every capability-owned claimant is what makes the resource eligible', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithTwoClaimants('run-a', {
    lifecycleLeased: true,
    capabilityLeased: true,
    lifecycleEffect: 'stop',
  });
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, true);
});

test('providers that disagree about what a release does to one resource are refused', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  // One provider says releasing retains the resource, the other says it stops
  // it. Honouring 'retain' would leave the manifest claiming a resource stays
  // up while the other provider's shutdown hook takes it down.
  const status = statusWithTwoClaimants('run-a', {
    lifecycleLeased: true,
    capabilityLeased: true,
    lifecycleEffect: 'retain',
    capabilityEffect: 'stop',
  });
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, false);
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_CLAIM_CONFLICT');
  assert.match(preview.runs[0]?.eligibility.reason ?? '', /browser-cdp/);
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop-resource:')),
    false,
    'a conflicting catalog must be refused before any mutation',
  );
});

test('restore inspects a retained resource before it acquires anything', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  let status = statusWithAffectedResources('run-a', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'retain' },
  ]);
  let resourceRunning = true;
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  ctx.deps.observeResources = async () =>
    resourceRunning ? [runningResource()] : [{ ...runningResource(), status: 'stopped' }];
  ctx.deps.releaseCapability = async () => {
    const own = structuredClone(status.leases[0]!);
    status = { ...status, leases: [{ ...own, state: 'released' as const }] };
    return { ok: true, released: [own], retained: [], effects: [], failures: [] };
  };
  // The shipped gateway provider acquires through its resource's own boot
  // action, so an acquire is exactly what silently revives a dead retained
  // resource. Modelling that is the point of this test.
  const acquireCapability = ctx.deps.acquireCapability;
  ctx.deps.acquireCapability = async (params) => {
    resourceRunning = true;
    return acquireCapability(params);
  };

  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(pausePreview.runs[0]?.eligibility.eligible, true);
  const parked = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retain-with-lease-park',
  });
  assert.equal(parked.ok, true);
  assert.equal(ctx.runs.get('run-a')!.park?.resourceManifest.resources[0]?.phase, 'retained');

  // The retained resource dies while the run is parked.
  resourceRunning = false;
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'retain-with-lease-restore',
  });

  assert.equal(restored.ok, false, 'a dead retained resource must fail the restore');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('acquire-capability:')),
    false,
    'nothing may be acquired before the retained resources are proven intact',
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
  );
  assert.equal(resourceRunning, false, 'the dead retained resource must not have been revived');
  const after = ctx.runs.get('run-a')!.park!;
  assert.equal(after.phase, 'partial', 'the fence stays until an operator looks at it');
  assert.match(
    after.resourceManifest.resources[0]?.error ?? '',
    /park never stopped it, so restore will not boot it/,
  );
  // The structural account, not the absence of an error: a successful boot
  // leaves no error, so only a recorded effect can prove none happened.
  // Reverting the ordering fix makes a `booted` effect appear here.
  const effects = after.restoreEffects ?? [];
  assert.deepEqual(
    effects
      .filter((effect) => effect.resourceId === 'browser-cdp')
      .map((effect) => ({ action: effect.action, ok: effect.ok })),
    [{ action: 'verified', ok: false }],
    'the dead retained resource was verified and found dead, and nothing booted it',
  );
  assert.equal(
    effects.some((effect) => effect.action === 'booted'),
    false,
  );
});

test('a declared retain resource with no boot hook is parkable, not RESOURCE_HOOKS_UNAVAILABLE', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  // The android-device shape: a physical device is health-checked and never
  // booted by us. Requiring a boot hook refused every slot with one attached,
  // before its `retain` declaration was ever read.
  ctx.deps.observeResources = async () => [
    {
      id: 'browser-cdp',
      definition: {
        type: 'device',
        label: 'Android device',
        streamable: false,
        controllable: true,
        hooks: { health: 'adb get-state', shutdown: 'true' },
      },
      status: 'running',
    },
  ];
  const status = statusWithAffectedResources('run-a', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'retain' },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.eligible, true);
  assert.deepEqual(
    preview.runs[0]?.resourceManifest.resources.map((resource) => ({
      resourceId: resource.resourceId,
      releaseEffect: resource.releaseEffect,
    })),
    [{ resourceId: 'browser-cdp', releaseEffect: 'retain' }],
  );
});

test('a resource with no boot hook and no retain claim is still refused', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.observeResources = async () => [
    {
      id: 'browser-cdp',
      definition: {
        type: 'device',
        label: 'Android device',
        streamable: false,
        controllable: true,
        hooks: { health: 'adb get-state', shutdown: 'true' },
      },
      status: 'running',
    },
  ];
  const status = statusWithAffectedResources('run-a', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'stop' },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'RESOURCE_HOOKS_UNAVAILABLE');
});

test('a retain resource with no way to health-check it is refused', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  ctx.deps.observeResources = async () => [
    {
      id: 'browser-cdp',
      definition: {
        type: 'device',
        label: 'Opaque device',
        streamable: false,
        controllable: true,
        hooks: { shutdown: 'true' },
      },
      status: 'running',
    },
  ];
  const status = statusWithAffectedResources('run-a', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'retain' },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'RESOURCE_HOOKS_UNAVAILABLE');
});

test('a gate park that already released a lease is never treated as zero-effect', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  // A gate park preserves the run's status by design and a retain-only
  // manifest reports every resource running, so with the runner observed back
  // up the residuals are indistinguishable from an intent that never ran. The
  // released lease is the only surviving evidence that it did.
  let status = statusWithAffectedResources('run-gate', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'retain' },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  ctx.deps.releaseCapability = async () => {
    const own = structuredClone(status.leases[0]!);
    status = { ...status, leases: [{ ...own, state: 'released' as const }] };
    return { ok: true, released: [own], retained: [], effects: [], failures: [] };
  };
  ctx.deps.runnerRunning = async () => 'running';

  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: ['run-gate'] },
  });
  const target = preview.runs.find((run) => run.runId === 'run-gate')!;
  assert.equal(target.eligibility.eligible, true);
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-gate', generation: target.generation }],
    operationId: 'gate-released-lease-not-zero-effect',
  });
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'partial');
  assert.equal(record.slotFreedAt, undefined, 'the free must not have landed');
  assert.equal(ctx.runs.get('run-gate')!.status, record.prePauseStatus);
  assert.deepEqual(
    record.residuals.resources.map((resource) => resource.state),
    ['running'],
  );
  assert.equal(record.residuals.runner, 'running');
  assert.equal(record.resourceManifest.capabilityLeases[0]?.state, 'released');

  await ctx.service.reconcile();
  assert.notEqual(
    ctx.runs.get('run-gate')!.park,
    null,
    'a record whose leases were released is not zero-effect and must not be discarded',
  );
});

test('restore records exactly one verified effect per retained resource and never a boot', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  let status = statusWithAffectedResources('run-a', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'retain' },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  ctx.deps.releaseCapability = async () => {
    const own = structuredClone(status.leases[0]!);
    status = { ...status, leases: [{ ...own, state: 'released' as const }] };
    return { ok: true, released: [own], retained: [], effects: [], failures: [] };
  };
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'effects-park',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  const restored = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'effects-restore',
  });
  assert.equal(restored.ok, true);

  // machine.pause.status is where a client reads this, so assert it there.
  const machineStatus = await ctx.service.status('machine-a');
  const effects = machineStatus.records.find((record) => record.runId === 'run-a')!.restoreEffects;
  assert.deepEqual(
    effects?.map((effect) => ({
      resourceId: effect.resourceId,
      action: effect.action,
      ok: effect.ok,
    })),
    [{ resourceId: 'browser-cdp', action: 'verified', ok: true }],
    'a retained resource is verified once and nothing else happens to it',
  );
  assert.equal(
    effects?.some((effect) => effect.action === 'booted'),
    false,
  );
  assert.equal(typeof effects?.[0]?.at, 'string');
});

test('restore records the boot it performed on a resource the park stopped', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'stop-effects-park',
  });
  const restorePreview = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
  });
  await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restorePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'stop-effects-restore',
  });
  const effects = ctx.runs.get('run-a')!.park!.restoreEffects;
  assert.deepEqual(
    effects?.map((effect) => ({
      resourceId: effect.resourceId,
      action: effect.action,
      ok: effect.ok,
    })),
    [{ resourceId: 'browser-cdp', action: 'booted', ok: true }],
    'a resource the park stopped is booted back, and the record says so',
  );
});

test('a conflicting catalog is named as a conflict even when the resource also lacks hooks', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  // The resource has no boot hook, so the hooks guard would also refuse it.
  // The operator needs to be told the catalog contradicts itself, which is the
  // thing they can fix; the hooks verdict would send them after the wrong bug.
  ctx.deps.observeResources = async () => [
    {
      id: 'browser-cdp',
      definition: {
        type: 'device',
        label: 'Device',
        streamable: false,
        controllable: true,
        hooks: { health: 'health', shutdown: 'true' },
      },
      status: 'running',
    },
  ];
  const status = statusWithTwoClaimants('run-a', {
    lifecycleLeased: true,
    capabilityLeased: true,
    lifecycleEffect: 'retain',
    capabilityEffect: 'stop',
  });
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'CAPABILITY_CLAIM_CONFLICT');
});

test('a retained resource with only a watch and no health hook is refused', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  // Resource polling reports a resource with no health hook as `unknown`
  // regardless of its watch config, so restore could never prove this one
  // stayed running. Accepting the claim would strand every park on the slot.
  ctx.deps.observeResources = async () => [
    {
      id: 'browser-cdp',
      definition: {
        type: 'device',
        label: 'Watched device',
        streamable: false,
        controllable: true,
        watch: { type: 'port-listen', port: '9323' },
        hooks: { shutdown: 'true' },
      },
      status: 'running',
    },
  ];
  const status = statusWithAffectedResources('run-a', [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect: 'retain' },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0]?.eligibility.code, 'RESOURCE_HOOKS_UNAVAILABLE');
  assert.match(preview.runs[0]?.eligibility.reason ?? '', /health/);
});

/** A park whose manifest holds one resource with the given release effect. */
async function parkWithEffect(ctx: Harness, releaseEffect: 'retain' | 'stop', runId = 'run-a') {
  let status = statusWithAffectedResources(runId, [
    { resourceId: 'browser-cdp', ownership: 'capability', releaseEffect },
  ]);
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  ctx.deps.releaseCapability = async () => {
    const own = structuredClone(status.leases[0]!);
    status = { ...status, leases: [{ ...own, state: 'released' as const }] };
    return { ok: true, released: [own], retained: [], effects: [], failures: [] };
  };
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId, generation: 3 }],
    operationId: `park-${releaseEffect}-${runId}`,
  });
}

async function restoreRun(ctx: Harness, operationId: string, runId = 'run-a') {
  const preview = await ctx.service.restore({ machine: 'machine-a', selector: { kind: 'all' } });
  return ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId, generation: 3 }],
    operationId,
  });
}

test('a boot performed by capability acquisition is recorded as booted, not verified', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  let running = true;
  ctx.deps.observeResources = async () =>
    running ? [runningResource()] : [{ ...runningResource(), status: 'stopped' }];
  await parkWithEffect(ctx, 'stop');
  // The park stopped it. The provider's acquire action is its resource's boot,
  // so the acquisition is what brings it back, and the record must say so
  // rather than calling the resulting running state a verification.
  running = false;
  const acquireCapability = ctx.deps.acquireCapability;
  ctx.deps.acquireCapability = async (params) => {
    running = true;
    reportSlotResourceLifecycle({
      slotId: params.slotId,
      resourceId: 'browser-cdp',
      action: 'boot',
      ok: true,
    });
    return acquireCapability(params);
  };
  const restored = await restoreRun(ctx, 'acquire-boot-restore');
  assert.equal(restored.ok, true);
  const effects = ctx.runs.get('run-a')!.park!.restoreEffects ?? [];
  assert.deepEqual(
    effects.map((effect) => ({
      resourceId: effect.resourceId,
      action: effect.action,
      ok: effect.ok,
    })),
    [{ resourceId: 'browser-cdp', action: 'booted', ok: true }],
    'the acquisition performed the boot, so the boot is what is recorded',
  );
  assert.equal(
    ctx.calls.some((call) => call.startsWith('start-resource:')),
    false,
    'the resource was already up by the time the boot loop looked, so nothing booted it twice',
  );
});

test('a restart of an already-running retained resource is recorded as a boot that should not have happened', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  await parkWithEffect(ctx, 'retain');
  // The resource never stops, so no before/after comparison could ever see
  // this. Only the code that ran the hook knows it ran.
  const acquireCapability = ctx.deps.acquireCapability;
  ctx.deps.acquireCapability = async (params) => {
    reportSlotResourceLifecycle({
      slotId: params.slotId,
      resourceId: 'browser-cdp',
      action: 'relaunch',
      ok: true,
    });
    return acquireCapability(params);
  };
  const restored = await restoreRun(ctx, 'retain-restart-restore');
  const effects = ctx.runs.get('run-a')!.park!.restoreEffects ?? [];
  const booted = effects.find((effect) => effect.action === 'booted');
  assert.notEqual(booted, undefined, 'the restart must be recorded');
  assert.equal(booted?.ok, false);
  assert.match(booted?.reason ?? '', /must never be booted by a restore/);
  assert.equal(restored.ok, false, 'restarting a retained resource fails the restore');
});

test('an unrelated control on the same slot during a restore is not blamed on the restore', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  await parkWithEffect(ctx, 'retain');
  // An operator's resource.control, the chat tool's resource control, and the
  // cleanup shutdown all reach the same hook runner without the machine lock a
  // restore holds. Booting a retained resource is the worst case: attributing
  // it would fail the restore for something it never did. A hook already in
  // flight when the restore began is the other half, and needs a real async
  // boundary, so it is covered in the resource-control test instead.
  const acquireCapability = ctx.deps.acquireCapability;
  ctx.deps.acquireCapability = async (params) => {
    await runWithResourceLifecycleContext('an-operator-somewhere-else', async () => {
      reportSlotResourceLifecycle({
        slotId: params.slotId,
        resourceId: 'browser-cdp',
        action: 'boot',
        ok: true,
      });
    });
    return acquireCapability(params);
  };
  const restored = await restoreRun(ctx, 'foreign-control-restore');
  assert.equal(restored.ok, true, 'someone else touching the slot must not fail this restore');
  const effects = ctx.runs.get('run-a')!.park!.restoreEffects ?? [];
  assert.deepEqual(
    effects.map((effect) => ({
      resourceId: effect.resourceId,
      action: effect.action,
      ok: effect.ok,
    })),
    [{ resourceId: 'browser-cdp', action: 'verified', ok: true }],
    'only what the restore itself initiated is recorded',
  );
});

test('a restore removes its lifecycle capture however it ends', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const before = activeResourceLifecycleCaptures();
  await parkWithEffect(ctx, 'retain');
  const ok = await restoreRun(ctx, 'capture-cleanup-restore');
  assert.equal(ok.ok, true);
  assert.equal(
    activeResourceLifecycleCaptures(),
    before,
    'a finished restore leaves no capture holding its record and effect buffer',
  );

  // And when the restore throws out of the context block, which is the only
  // thing the `finally` is for. An acquire failure would not do: the loop
  // catches it and the restore settles normally down the happy path.
  const failing = harness([activeRun('run-b', 'slot-b')]);
  const pausePreview = await failing.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await failing.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-b', generation: 3 }],
    operationId: 'capture-cleanup-throw-park',
  });
  // The observation after the acquisitions is not wrapped, so this propagates.
  let exploding = false;
  failing.deps.observeResources = async () => {
    if (exploding) throw new Error('the node went away mid-restore');
    return [{ ...runningResource(), status: 'stopped' }];
  };
  exploding = true;
  // However the batch settles this — the throw unwinds through the context
  // block and the `finally` either way — the capture must be gone.
  await restoreRun(failing, 'capture-cleanup-throw', 'run-b').catch(() => undefined);
  const record = failing.runs.get('run-b')?.park;
  // Only the propagating throw settles with this code; the caught pre-capture
  // observation failure carries a different one, so this cannot pass vacuously.
  assert.equal(
    record?.errors.some(
      (error) =>
        error.code === 'UNEXPECTED_EFFECT_FAILURE' &&
        /the node went away mid-restore/.test(error.message),
    ),
    true,
    'the throw really happened inside the restore and unwound to the settlement',
  );
  assert.equal(
    activeResourceLifecycleCaptures(),
    before,
    'a restore that threw leaves no capture behind either',
  );
});

test('an override that delegates to the previous stub still reports exactly once', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  // The natural way to add behaviour to a stub is to keep the old one and call
  // it. Wrapping that again would report the same boot twice and invent an
  // effect the Gateway never produced.
  const inner = ctx.deps.startResource;
  ctx.deps.startResource = async (slotId, resourceId) => inner(slotId, resourceId);
  const pausePreview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: pausePreview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'delegating-override-park',
  });
  const restored = await restoreRun(ctx, 'delegating-override-restore');
  assert.equal(restored.ok, true);
  assert.deepEqual(
    (ctx.runs.get('run-a')!.park!.restoreEffects ?? []).map((effect) => ({
      resourceId: effect.resourceId,
      action: effect.action,
      ok: effect.ok,
    })),
    [{ resourceId: 'browser-cdp', action: 'booted', ok: true }],
  );
});

function nativeParkHandle(runId: string, slotId: string): MachinePauseNativeRecoveryHandle {
  return {
    version: 2,
    transport: 'native',
    runnerId: 'claude',
    contextId: 'primary',
    sessionId: `session-${runId}`,
    nativeSessionId: `native-${runId}`,
    ownerPrincipalId: 'owner',
    executionNodeId: 'node-a',
    leaseId: `lease-${runId}`,
    generation: 'native-generation',
    launchDigest: 'launch-digest',
    slotId,
    cwd: `/fixture/${slotId}`,
    model: 'sonnet',
    capturedAt: '2026-08-21T00:00:00.000Z',
  };
}

test('native release stops its owned worker before resources and restores the original slot', async () => {
  const run = activeRun('run-a', 'slot-a');
  run.transport = 'native';
  const ctx = harness([run]);
  ctx.deps.resolveRecoveryHandle = async () => nativeParkHandle(run.id, run.slotId!);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  const parked = await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: run.id, generation: 3 }],
    operationId: 'native-park',
  });
  assert.equal(parked.ok, true);
  assert.equal(parked.records[0]?.recoveryHandle?.version, 2);
  const stop = ctx.calls.indexOf('stop-runner:run-a');
  assert.ok(stop >= 0 && stop < ctx.calls.findIndex((call) => call.startsWith('stop-resource:')));
  const restore = await ctx.service.restore({ machine: 'machine-a', selector: { kind: 'all' } });
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restore.previewId,
    reviewedTargets: [{ runId: run.id, generation: 3 }],
    operationId: 'native-restore',
  });
  assert.equal(result.ok, true, JSON.stringify(result.records));
  assert.equal(ctx.runs.get(run.id)?.slotId, 'slot-a');
  assert.equal(ctx.runs.get(run.id)?.park?.recoveryProof?.acknowledgement.kind, 'structured');
});

test('a live native restore retry reconciles continuation acceptance before orchestration resumes', async () => {
  const run = activeRun('run-a', 'slot-a');
  run.transport = 'native';
  run.status = 'paused';
  run.park = {
    ...parkedRecord(run.id, run.slotId!),
    mode: 'release',
    phase: 'partial',
    recoveryHandle: nativeParkHandle(run.id, run.slotId!),
    residuals: { runner: 'running', resources: [] },
  };
  const ctx = harness([run]);
  const reload = ctx.deps.reloadRunner;
  let reconciliations = 0;
  ctx.deps.reloadRunner = async (...args) => {
    reconciliations++;
    if (reconciliations === 1) throw new Error('continuation acceptance unconfirmed');
    return reload(...args);
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const preview = await ctx.service.restore({ machine: 'machine-a', selector: { kind: 'all' } });
    const result = await ctx.service.restore({
      machine: 'machine-a',
      selector: { kind: 'all' },
      execute: true,
      previewId: preview.previewId,
      reviewedTargets: [{ runId: run.id, generation: 3 }],
      operationId: `native-retry-${attempt}`,
    });
    assert.equal(result.ok, attempt === 2, JSON.stringify(result.records));
    if (attempt === 1) {
      assert.equal(ctx.calls.includes('resume:run-a'), false);
      assert.equal(ctx.runs.get(run.id)?.park?.recoveryProof, undefined);
    }
  }
  assert.equal(reconciliations, 2);
  assert.equal(ctx.runs.get(run.id)?.park?.recoveryProof?.acknowledgement.kind, 'structured');
});

test('native freed-slot restore refuses without its native relocation capability', async () => {
  const ctx = await rehomeHarness();
  const run = ctx.runs.get('run-gate')!;
  run.transport = 'native';
  run.park!.recoveryHandle = nativeParkHandle(run.id, 'slot-a');
  const { preview } = await previewFreedRestore(ctx);
  assert.equal(preview.runs[0]?.eligibility.eligible, false);
  assert.match(preview.runs[0]!.eligibility.reason, /Native relocation capability is unavailable/);
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('claim-slot:')),
    false,
  );
});

test('native relocation uses shared slot claims and never rehosts the successor terminal', async () => {
  const ctx = await rehomeHarness();
  const run = ctx.runs.get('run-gate')!;
  run.transport = 'native';
  run.park!.recoveryHandle = {
    ...nativeParkHandle(run.id, 'slot-a'),
    stateDirectory: '/state/session',
  };
  ctx.deps.rehomeNativeHandle = async (_run, handle, slotId) => ({
    ...handle,
    slotId,
    cwd: `/fixture/${slotId}`,
    relocation: { fromSlotId: handle.slotId, fromCwd: handle.cwd },
  });
  ctx.deps.inspectParkHost = async (_run, handle) => ({
    ok: true,
    disposition: 'exact',
    recoveryHandle: handle,
  });
  ctx.deps.rehostParkTarget = async (_run, handle) => ({
    ok: true,
    disposition: 'exact',
    recoveryHandle: handle,
  });
  const { preview, entry } = await previewFreedRestore(ctx);
  assert.equal(entry.eligibility.eligible, true, entry.eligibility.reason);
  assert.equal(entry.restoreTarget.slotId, 'slot-b');
  assert.equal(run.slotId, 'slot-a');
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'include', runIds: [run.id] },
    execute: true,
    previewId: preview.previewId,
    reviewedTargets: [{ runId: run.id, generation: 3 }],
    operationId: 'native-rehome',
  });
  assert.equal(result.ok, true, JSON.stringify(result.records));
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-successor');
  assert.equal(ctx.slotOwners.get('slot-b'), run.id);
  assert.equal(run.slotId, 'slot-b');
  const handle = run.park!.recoveryHandle;
  assert.equal(handle?.version, 2);
  if (handle?.version !== 2) throw new Error('Native handle missing');
  assert.equal(handle.sessionId, `session-${run.id}`);
  assert.equal(handle.leaseId, `lease-${run.id}`);
  assert.deepEqual(handle.relocation, { fromSlotId: 'slot-a', fromCwd: '/fixture/slot-a' });
});

for (const status of ['monitoring', 'ci-watching'] as const) {
  test(`${status} release park preserves its branch, releases ownership and restores it`, async () => {
    const ctx = harness([activeRun('run-release', 'slot-a', status)]);
    const before = structuredClone(ctx.workspaces.get('slot-a'));
    const preview = await ctx.service.preview({
      machine: 'machine-a',
      mode: 'release',
      selector: { kind: 'all' },
    });
    assert.equal(preview.runs[0].slotDisposition, 'freed');
    const result = await ctx.service.execute({
      machine: 'machine-a',
      mode: 'release',
      previewId: preview.previewId,
      reviewedTargets: [{ runId: 'run-release', generation: 3 }],
      operationId: 'release-monitor',
    });
    assert.equal(result.ok, true);
    assert.equal(ctx.runs.get('run-release')?.status, 'paused');
    assert.equal(ctx.slotOwners.get('slot-a'), null);
    assert.equal(ctx.workspaces.get('slot-a')?.branch, null);
    assert.equal(ctx.runs.get('run-release')?.park?.preservedWorkspace?.headSha, before?.headSha);
    const restore = await ctx.service.restore({ machine: 'machine-a', selector: { kind: 'all' } });
    const restored = await ctx.service.restore({
      machine: 'machine-a',
      selector: { kind: 'all' },
      execute: true,
      previewId: restore.previewId,
      reviewedTargets: [{ runId: 'run-release', generation: 3 }],
      operationId: 'restore-monitor',
    });
    assert.equal(restored.ok, true);
    assert.equal(ctx.slotOwners.get('slot-a'), 'run-release');
    assert.equal(ctx.workspaces.get('slot-a')?.branch, before?.branch);
    assert.equal(ctx.runs.get('run-release')?.status, status);
  });
}

test('release-mode monitoring refuses unpreservable detached dirty work before stopping anything', async () => {
  const ctx = harness([activeRun('run-dirty', 'slot-a')]);
  ctx.workspaces.get('slot-a')!.branch = null;
  ctx.workspaces.get('slot-a')!.dirtyPaths = [' M product.ts'];
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  assert.equal(preview.runs[0].eligibility.eligible, false);
  assert.match(preview.runs[0].eligibility.reason, /uncommitted changes/);
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-dirty');
  assert.equal(
    ctx.calls.some((call) => call.startsWith('stop:')),
    false,
  );
});

test('restore re-prepares capped dev servers before checking retained resources', async () => {
  const ctx = harness([activeRun('run-a', 'slot-a')]);
  const status = statusWithAffectedResources(
    'run-a',
    [{ resourceId: 'browser-cdp', ownership: 'slot-lifecycle', releaseEffect: 'retain' }],
    { leases: false },
  );
  ctx.deps.capabilityStatus = async () => structuredClone(status);
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'all' },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'fixture-idle-park',
  });
  let prepared = false;
  ctx.deps.prepareIdleDevServers = async (slotId, runId) => {
    assert.equal(slotId, 'slot-a');
    assert.equal(runId, 'run-a');
    prepared = true;
  };
  const observe = ctx.deps.observeResources;
  ctx.deps.observeResources = async (slotId) => {
    assert.equal(prepared, true, 'idle re-prepare runs before retained-resource verification');
    return observe(slotId);
  };
  const restore = await ctx.service.restore({ machine: 'machine-a', selector: { kind: 'all' } });
  const result = await ctx.service.restore({
    machine: 'machine-a',
    selector: { kind: 'all' },
    execute: true,
    previewId: restore.previewId,
    reviewedTargets: [{ runId: 'run-a', generation: 3 }],
    operationId: 'fixture-idle-restore',
  });
  assert.equal(result.ok, true);
  assert.equal(prepared, true);
});

// ─── ADR-080 Part B Lean V1 (LV1-8): journal before `parked`, keyed frees ───

async function releasePark(ctx: Harness, runId = 'run-gate'): Promise<void> {
  const preview = await ctx.service.preview({
    machine: 'machine-a',
    mode: 'release',
    selector: { kind: 'include', runIds: [runId] },
  });
  await ctx.service.execute({
    machine: 'machine-a',
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId, generation: 3 }],
  });
}

/** A freeing park interrupted after its journal was written, before `parked`. */
function interruptedFree(run: Run, overrides: Partial<MachineParkRecord> = {}): MachineParkRecord {
  return {
    ...parkedRecord(run.id, 'slot-a'),
    mode: 'release',
    phase: 'resources-stopping',
    slotDisposition: 'freed',
    prePauseStatus: 'human-gating',
    recoveryHandle: recoveryHandle(run.id, 'slot-a'),
    slotEpoch: 1,
    residualsVerifiedAt: '2026-08-21T00:00:09.000Z',
    residuals: { runner: 'stopped', resources: [] },
    ...overrides,
  };
}

test('LV1-8: the free-slot journal, with verified residuals and K, is durable before parked', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const writeIntentJournal = ctx.deps.writeIntentJournal;
  const atJournal: Array<{ phase: string; record: MachineParkRecord }> = [];
  ctx.deps.writeIntentJournal = async (kind, records, scopeId) => {
    if (kind === 'free-slot') {
      atJournal.push({ phase: ctx.runs.get('run-gate')!.park!.phase, record: records[0]! });
    }
    return writeIntentJournal(kind, records, scopeId);
  };
  await releasePark(ctx);
  assert.equal(atJournal.length, 1);
  assert.notEqual(atJournal[0]!.phase, 'parked', 'parked is not published before the journal');
  assert.equal(atJournal[0]!.record.slotEpoch, 1);
  assert.ok(atJournal[0]!.record.residualsVerifiedAt);
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'parked');
  assert.ok(record.slotFreedAt);
  assert.equal(ctx.slotOwners.get('slot-a'), null);
});

test('LV1-8: a failed free-slot journal leaves the park partial and never parked', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const writeIntentJournal = ctx.deps.writeIntentJournal;
  const phases: string[] = [];
  const persistRun = ctx.deps.persistRun;
  ctx.deps.persistRun = async (run, reason) => {
    if (run.park) phases.push(run.park.phase);
    return persistRun(run, reason);
  };
  ctx.deps.writeIntentJournal = async (kind, records, scopeId) => {
    if (kind === 'free-slot') throw new Error('disk full');
    return writeIntentJournal(kind, records, scopeId);
  };
  await releasePark(ctx);
  assert.equal(ctx.runs.get('run-gate')!.park!.phase, 'partial');
  assert.equal(phases.includes('parked'), false, 'parked was never published');
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate');
});

test('LV1-8: a stale slot epoch refuses the free; the slot stays with the parked run', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  const stopRunner = ctx.deps.stopRunner;
  ctx.deps.stopRunner = async (run, handle) => {
    // A claim re-bound the slot under a new epoch after the park took effect.
    ctx.slotEpochs.set('slot-a', 2);
    return stopRunner(run, handle);
  };
  await releasePark(ctx);
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.slotEpoch, 1);
  assert.equal(record.slotFreedAt, undefined);
  assert.equal(record.phase, 'partial');
  assert.ok(record.errors.some((error) => error.action === 'slot.free'));
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate');
});

test('LV1-8: a crash between journal and parked is finished by reconcile under the same K', async () => {
  const run = gateHeldRun('run-gate', 'slot-a');
  run.park = interruptedFree(run);
  const ctx = harness([run]);
  ctx.runnerStates.set('run-gate', 'stopped');
  await ctx.deps.writeIntentJournal('free-slot', [structuredClone(run.park)], run.id);
  await ctx.service.reconcile();
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'parked');
  assert.ok(record.slotFreedAt);
  assert.equal(ctx.slotOwners.get('slot-a'), null);
  assert.equal(ctx.freeSlotJournals.size, 0);
});

test('LV1-8: replay never frees under a stale epoch or a superseded operation', async () => {
  for (const stale of ['epoch', 'operation'] as const) {
    const run = gateHeldRun('run-gate', 'slot-a');
    run.park = interruptedFree(run, { operationId: 'park-current' });
    const ctx = harness([run]);
    ctx.runnerStates.set('run-gate', 'stopped');
    const journalled = interruptedFree(run, {
      operationId: stale === 'operation' ? 'park-superseded' : 'park-current',
    });
    if (stale === 'epoch') ctx.slotEpochs.set('slot-a', 2);
    await ctx.deps.writeIntentJournal('free-slot', [journalled], run.id);
    await ctx.service.reconcile();
    assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate', `${stale}: slot not freed`);
    assert.equal(ctx.runs.get('run-gate')!.park!.slotFreedAt, undefined, stale);
  }
});

test('LV1-8: a free journalled before parks recorded an epoch still frees after upgrade', async () => {
  const run = gateHeldRun('run-gate', 'slot-a');
  run.park = interruptedFree(run, { slotEpoch: undefined });
  const ctx = harness([run]);
  ctx.runnerStates.set('run-gate', 'stopped');
  await ctx.deps.writeIntentJournal('free-slot', [structuredClone(run.park)], run.id);
  await ctx.service.reconcile();
  assert.equal(ctx.slotOwners.get('slot-a'), null, 'the owner + operation CAS freed it');
  assert.ok(ctx.runs.get('run-gate')!.park!.slotFreedAt);
});

test('LV1-8: parking does not free a slot whose run still holds a shared-device window', async () => {
  const ctx = harness([gateHeldRun('run-gate', 'slot-a')]);
  ctx.deps.sharedWindowsHeld = async (runId) => (runId === 'run-gate' ? ['window-1'] : []);
  await releasePark(ctx);
  const record = ctx.runs.get('run-gate')!.park!;
  assert.equal(record.phase, 'partial');
  assert.ok(record.errors.some((error) => error.action === 'shared.window-open'));
  assert.equal(
    ctx.calls.some((call) => call.startsWith('free-journal-write:')),
    false,
  );
  assert.equal(ctx.slotOwners.get('slot-a'), 'run-gate');
});
