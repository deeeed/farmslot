import type {
  ExecResult,
  MachineParkRecord,
  MachineParkRehome,
  MachineParkReloadTier,
  MachineParkWorkspace,
  MachinePauseNativeRecoveryHandle,
  MachinePausePreviewResult,
  MachinePauseRecoveryHandle,
  MachinePauseRestorePreviewRun,
  MachinePauseSelector,
  QueueRestoreTrigger,
  ResourcePressureMachine,
  Run,
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityAffectedOwnership,
  RuntimeCapabilityAffectedReleaseEffect,
  RuntimeCapabilityReleaseResult,
  RuntimeCapabilityStatusResult,
  SlotResource,
} from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import type { ExecOnSlotOptions } from '../core/exec.js';
import type {
  activeRunSlotIds,
  findBestSlot,
  parkPreservedSlotIds,
  slotClaimBlockedByRelease,
  SlotScoringProjectConfig,
} from '../dispatch/slot-scoring.js';
import type { loadFleetStatus } from '../fleet/state.js';
import type { RunResumeAcknowledgement } from '../run-lifecycle/resume-types.js';
import type { SessionPortability } from '../runners/registry.js';
import type {
  RunnerParkHostOwnership,
  RunnerParkHostPlan as TerminalParkHostPlan,
} from '../runners/session-lifecycle.js';

import type { ColdContinuationArtifacts } from './cold-continuation.js';
import type { MachineParkingIntentJournal, MachineParkingIntentKind } from './journal.js';

export type Fleet = Awaited<ReturnType<typeof loadFleetStatus>>;

export type RunnerParkHostPlan =
  | TerminalParkHostPlan
  | { ok: true; disposition: 'exact' | 'rehost'; recoveryHandle: MachinePauseRecoveryHandle };

export type MachineParkingRecoveryProof = NonNullable<MachineParkRecord['recoveryProof']>;

/**
 * Why the original slot cannot take the run back, split by what an operator can
 * do about it.
 *
 * `taken` means another run holds it — the slot is not coming back on its own,
 * and that is the only case a re-home answers. `transient` means the slot is
 * still this run's to wait for: preparing, mid-release, or without a status row
 * yet. Re-homing there would abandon a slot that is about to be free again, and
 * the copy would tell the operator a successor took it when none did.
 */
export type SlotRestoreAvailability =
  | { ok: true }
  | { ok: false; kind: 'taken' | 'transient'; reason: string };

/** Everything a re-home's write-ahead moves, so a lost claim can put it back. */
export interface RehomeRollback {
  slotId: string;
  runSlotId: string | null;
  rehome?: MachineParkRehome;
  recoveryHandle: MachinePauseRecoveryHandle | null;
  reloadTier?: MachineParkReloadTier;
}

/**
 * The slot a restore will re-bind, and what it takes to get there.
 *
 * `slotId` equals the record's own slot for the ordinary case. When a successor
 * took that slot it names the re-home target instead, and `handle` carries the
 * recovery handle re-bound to the target's tmux session — the conversation is
 * unchanged, only its host moved.
 */
export type RestoreSlotTarget =
  | { kind: 'original'; slotId: string }
  | {
      kind: 'rehome';
      slotId: string;
      /** Why the original could not take the run back. */
      reason: string;
      /** The handle re-bound to the target's tmux session. */
      handle: MachinePauseRecoveryHandle;
      /** The host plan the resolver proved on this target, so the preview reuses it. */
      host: RunnerParkHostPlan;
      /** Reload tier resolved for this re-home (`'warm-session'` vs `'cold-continuation'`). */
      reloadTier: MachineParkReloadTier;
    };

/** ADR-080 B5: the exact transition a slot free belongs to. */
export interface SlotFreeKey {
  slotId: string;
  runId: string;
  slotEpoch: number;
  operationId: string;
}

export interface MachineParkingDependencies {
  now(): string;
  operationId(): string;
  allRuns(): Run[];
  getRun(runId: string): Run | undefined;
  loadFleet(): Promise<Fleet>;
  updatePark(runId: string, park: MachineParkRecord | null): Run;
  /**
   * Move the run's slot binding when a restore re-homes it into a different
   * slot. Written in the same stage as the record's own `slotId`, because
   * every later step — the workspace checkout, the resource observation, the
   * runner reload — resolves its target through one or the other.
   */
  setRunSlot(runId: string, slotId: string | null): Run;
  /** Runner-declared: does a persisted session resolve outside its recorded workspace. */
  sessionPortability(runnerId: string): SessionPortability;
  rehomeNativeHandle?(
    run: Run,
    handle: MachinePauseNativeRecoveryHandle,
    slotId: string,
  ): Promise<MachinePauseNativeRecoveryHandle>;
  /**
   * Per-project branch-tracking config, so a re-home target is scored by the
   * same rules dispatch scores a new run's slot with rather than by a second
   * copy of them.
   */
  projectConfigs(): Promise<Readonly<Record<string, SlotScoringProjectConfig>>>;
  /** The tmux session that owns a slot, so a re-homed handle can be bound to it. */
  resolveSlotSession(slotId: string): Promise<string>;
  /**
   * Machines whose sustained-pressure admission decision is rejected. A re-home
   * is a dispatch onto a slot, so it must respect the same admission gate a new
   * run does — landing a restored worker on a machine dispatch is refusing to
   * use would be the one path around it.
   */
  pressureRejectedMachines(machines: readonly string[]): Promise<ReadonlySet<string>>;
  persistRun(run: Run, reason: string): Promise<void>;
  writeIntentJournal(
    kind: MachineParkingIntentKind,
    records: MachineParkRecord[],
    scopeId?: string,
  ): Promise<void>;
  deleteIntentJournal(
    machine: string,
    kind: MachineParkingIntentKind,
    operationId: string,
    scopeId?: string,
  ): Promise<void>;
  loadIntentJournals(): Promise<MachineParkingIntentJournal[]>;
  emit(event: string, payload: unknown): Promise<void>;
  pressure(machine: string): Promise<ResourcePressureMachine | undefined>;
  observeResources(slotId: string): Promise<SlotResource[]>;
  capabilityStatus(slotId: string, runId?: string): Promise<RuntimeCapabilityStatusResult>;
  releaseCapability(params: {
    slotId: string;
    runId: string;
    leaseId: string;
    capabilityId: string;
    keepWarm?: boolean;
  }): Promise<RuntimeCapabilityReleaseResult>;
  acquireCapability(
    params: RuntimeCapabilityAcquireParams,
  ): Promise<RuntimeCapabilityAcquireResult>;
  /** Declaration-only runner capability check; no session probe, no side effect. */
  inspectRunnerReload(run: Run): Promise<RunnerReloadInspection>;
  /** Read-only: which branch the slot's working tree holds and whether it is clean. */
  inspectParkWorkspace(run: Run): Promise<ParkWorkspaceInspection>;
  /** Take the parked branch out of the working tree so the next prepare cannot move it. */
  detachParkedWorkspace(
    run: Run,
    expected: MachineParkWorkspace,
  ): Promise<Partial<Pick<MachineParkWorkspace, 'wipRef' | 'wipSha' | 'baseSha'>> | void>;
  /** Enqueue a deferred restore on the dispatch queue when slots are busy or pressure-held. */
  enqueueRestore?(params: {
    runId: string;
    project: string;
    machineId?: string;
    slotId?: string;
    trigger: QueueRestoreTrigger;
  }): Promise<{ id: string }> | { id: string };
  /** Wake queue dispatch when a slot release lands. */
  onSlotFreed?(slotId: string): void;
  /**
   * ADR-075 Phase 2: true when eligible queued work (`restore` or `dispatch`)
   * for the same project waits on `machine`, allowing reusable warm infra to be
   * retained across back-to-back runs under normal pressure.
   */
  hasQueuedSameProjectWork?(
    project: string,
    machine: string,
    excludeRunId?: string,
  ): boolean | Promise<boolean>;
  /** Mirror detached CI watch flag onto the Run record when parking/restoring `ci-watching` runs. */
  setRunDetachedCiWatch?(runId: string, detachedCiWatch: boolean): Run;
  /** Resolve the GitHub `owner/repo` tracked by detached CI watch when a `ci-watching` run parks. */
  resolveDetachedCiRepo?(run: Run): Promise<string | undefined>;
  /** Read-only host verification for Tier-2 cold continuation re-home. */
  inspectColdContinuationHost?(
    run: Run,
    handle: MachinePauseRecoveryHandle,
  ): Promise<RunnerParkHostPlan>;
  /** Re-host a tmux pane for Tier-2 cold continuation launch. */
  rehostColdContinuationTarget?(
    run: Run,
    handle: MachinePauseRecoveryHandle,
  ): Promise<RunnerParkHostPlan>;
  /** Collect retained task artifacts (`HANDOFF.md`, `SIGNAL.json`, checklist, diff stat) for Tier-2 prompt. */
  readColdContinuationArtifacts?(
    run: Run,
    record: MachineParkRecord,
  ): Promise<ColdContinuationArtifacts>;
  /** Launch a fresh Tier-2 cold continuation worker turn in the existing run lineage. */
  reloadColdContinuation?(
    run: Run,
    handle: MachinePauseRecoveryHandle,
    continuationPrompt: string,
    record: MachineParkRecord,
  ): Promise<MachineParkingRecoveryProof>;
  /**
   * Release slot ownership while the parked run keeps its slotId. CAS on the
   * whole key: a stale slot epoch or a superseded park operation frees nothing.
   */
  freeSlotOwnership(key: SlotFreeKey): Promise<boolean>;
  /** ADR-080 B5: open shared-device windows the run still holds; parking frees none while any remain. */
  sharedWindowsHeld?(runId: string): Promise<string[]>;
  /**
   * Bind a freed slot back to the run it was freed from. CAS on the slot still
   * being unowned, so a restore can never take a slot dispatch already gave
   * away.
   */
  claimSlotOwnership(run: Run, slotId: string): Promise<boolean>;
  /** Read-only: where the preserved branch ref points now, or null when it is gone. */
  preservedBranchTip(run: Run, workspace: MachineParkWorkspace): Promise<string | null>;
  /** Read-only: can the persisted runner session be reloaded on this slot, and where. */
  inspectParkHost(
    run: Run,
    handle: MachinePauseRecoveryHandle,
    ownership?: RunnerParkHostOwnership,
  ): Promise<RunnerParkHostPlan>;
  /** Bind the persisted runner session to a pane a reload can run in. */
  rehostParkTarget(
    run: Run,
    handle: MachinePauseRecoveryHandle,
    ownership?: RunnerParkHostOwnership,
  ): Promise<RunnerParkHostPlan>;
  /** Point the run's agent context at the re-hosted pane so operator attach works. */
  rebindAgentContextTarget(run: Run, handle: MachinePauseRecoveryHandle): Promise<void>;
  /**
   * Tell the posture reconciler the park its `parked` posture described is
   * over. Without it every client reads a restored run as parked with a dead
   * worker, because the posture records the policy that was applied rather than
   * where the run is now.
   */
  recordParkRestoredPosture(runId: string): Promise<void>;
  /** The slot row as one snapshot, so owner and lifecycle cannot be read torn. */
  slotRow(slotId: string): Promise<Readonly<Record<string, unknown>> | null>;
  /** Put a detached branch back in the working tree when a park will not finish. */
  reattachParkedWorkspace(run: Run, workspace: MachineParkWorkspace): Promise<void>;
  resolveRecoveryHandle(run: Run): Promise<MachinePauseRecoveryHandle>;
  inspectRecoveryHandle(
    run: Run,
    handle: MachinePauseRecoveryHandle,
    expectedRunnerState: 'live' | 'stopped' | 'stopped-or-live',
  ): Promise<void>;
  pauseRun(runId: string, emit: (event: string, payload: unknown) => void): Promise<void>;
  resumeRun(
    runId: string,
    emit: (event: string, payload: unknown) => void,
    options: { suppressMonitorNudge: boolean },
  ): Promise<RunResumeAcknowledgement>;
  stopRunner(run: Run, handle: MachinePauseRecoveryHandle): Promise<void>;
  reloadRunner(
    run: Run,
    handle: MachinePauseRecoveryHandle,
    continuationPrompt: string,
  ): Promise<MachineParkingRecoveryProof>;
  runnerRunning(
    run: Run,
    handle: MachinePauseRecoveryHandle,
  ): Promise<'running' | 'stopped' | 'unknown'>;
  prepareIdleDevServers?(slotId: string, runId: string): Promise<void>;
  stopResource(slotId: string, resourceId: string): Promise<{ ok: boolean; detail?: string }>;
  startResource(slotId: string, resourceId: string): Promise<{ ok: boolean; detail?: string }>;
}

/**
 * What the slot's working tree currently holds. `branch` is null when HEAD is
 * already detached, which means there is no branch ref for the next occupant's
 * prepare to move and nothing to preserve.
 */
export interface ParkWorkspaceInspection {
  branch: string | null;
  headSha: string | null;
  dirtyPaths: string[];
  /** Aggregate byte size of dirty/untracked non-ignored files when measured. */
  dirtyBytes?: number;
  /** Set when dirty working-tree changes exceed safe WIP snapshot limits. */
  wipRefusalReason?: string;
}

/** What the runner registry declares about stopping and reloading a session. */
export interface RunnerReloadInspection {
  runnerId: string;
  supported: boolean;
  reason?: string;
}

/** What a gate-resolution-triggered restore did, or why it refused. */
export type MachineParkGateRestoreResult =
  | {
      ok: true;
      runId: string;
      slotId: string;
      restoredGeneration: number;
      reloadedSessionId: string;
      /** The gate loop had exited, so the gate was re-presented as a new decision. */
      gateReplayed: boolean;
      record: MachineParkRecord;
    }
  | {
      ok: false;
      runId: string;
      slotId: string;
      /** A `MachineParkEligibilityCode`, or `RESTORE_PARTIAL` for an attempt that started. */
      code: string;
      reason: string;
      record: MachineParkRecord;
    };

export interface MachineParkingCancelEffect {
  name: string;
  status: 'ok' | 'failed' | 'skipped';
  detail?: string;
}

export interface CachedPreview {
  kind: 'pause' | 'restore';
  createdAtMs: number;
  pause?: MachinePausePreviewResult;
  restore?: {
    machine: string;
    selector: MachinePauseSelector;
    previewId: string;
    runs: MachinePauseRestorePreviewRun[];
  };
}

export interface PressureCacheEntry {
  expiresAt: number;
  value?: ResourcePressureMachine;
  inFlight?: Promise<ResourcePressureMachine | undefined>;
}

/** One provider's resolved claim on a slot resource, declared or derived. */
export interface EffectiveAffectedResource {
  resourceId: string;
  ownership: RuntimeCapabilityAffectedOwnership;
  releaseEffect: RuntimeCapabilityAffectedReleaseEffect;
  /** True when the project catalog stated the claim instead of us deriving it. */
  declared: boolean;
}

export type SlotCommandExecutor = (
  vars: SlotVars,
  command: string,
  options?: ExecOnSlotOptions,
) => Promise<ExecResult>;

export interface SlotScoringAdapter {
  activeRunSlotIds: typeof activeRunSlotIds;
  findBestSlot: typeof findBestSlot;
  parkPreservedSlotIds: typeof parkPreservedSlotIds;
  slotClaimBlockedByRelease: typeof slotClaimBlockedByRelease;
}

export interface ParkingContext {
  readonly deps: MachineParkingDependencies;
  readonly recoveryHandles: Map<string, MachinePauseRecoveryHandle>;
  readonly parkWorkspaces: Map<string, MachineParkWorkspace>;
  readonly pressureCache: Map<string, PressureCacheEntry>;
  readonly loadSlotScoring: () => Promise<SlotScoringAdapter>;
}
