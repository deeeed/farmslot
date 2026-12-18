import type { AgentContextTarget, SafetyTier } from '../agents.js';

import type {
  MachineParkPhase,
  MachineParkResourceManifest,
  MachineParkRestoreEffect,
  MachineParkSlotDisposition,
  MachinePauseMode,
} from './machine-park-eligibility.js';
import type { RunStatus, RunStepStatus } from './status.js';

/** Exact persisted runner identity required to restore a released worker. */
export interface MachinePauseTerminalRecoveryHandle {
  version: 1;
  runnerId: string;
  contextId: string;
  sessionId: string;
  sessionPath: string;
  target: AgentContextTarget & { paneId: string };
  model: string | null;
  effort?: string | null;
  safetyTier?: SafetyTier;
  runtimeDir?: string;
  taskDir?: string;
  capturedAt: string;
}

/** Native workers retain host and task-lease identity without a terminal target. */
export interface MachinePauseNativeRecoveryHandle {
  version: 2;
  transport: 'native';
  runnerId: string;
  contextId: string;
  /** Saved runner conversation, distinct from the host's session id. */
  sessionId: string;
  nativeSessionId: string;
  /** Original host state; never migrated implicitly for legacy workers. */
  stateDirectory?: string;
  relocation?: { fromSlotId: string; fromCwd: string };
  taskBundle?: { relativeDirectory: string; digest: string };
  executionNodeId: string;
  ownerPrincipalId: string;
  leaseId: string;
  generation: string;
  launchDigest: string;
  profile?: import('../../rpc/native-profile.js').NativeProfileReference;
  slotId: string;
  cwd: string;
  model: string;
  capturedAt: string;
}

export type MachinePauseRecoveryHandle =
  | MachinePauseTerminalRecoveryHandle
  | MachinePauseNativeRecoveryHandle;

export interface MachineParkError {
  phase: MachineParkPhase;
  action: string;
  code: string;
  message: string;
  occurredAt: string;
  retryable: boolean;
  resourceId?: string;
}

export type MachineParkResidualState = 'running' | 'stopped' | 'unknown';

export interface MachineParkResiduals {
  runner: MachineParkResidualState;
  resources: Array<{
    resourceId: string;
    state: MachineParkResidualState;
    detail?: string;
  }>;
}

export interface MachineParkCurrentStep {
  index: number;
  name: string;
  status: RunStepStatus;
}

/**
 * The git identity a freeing park took out of the slot's working tree.
 *
 * A linked worktree keeps the parked run's branch checked out, and the next
 * occupant's prepare resets the checked-out branch to its base ref — which
 * would move the parked branch and discard its commits. The park detaches HEAD
 * first and records what it detached from, so the branch ref survives at
 * `headSha` and restore can check it out again.
 */
export interface MachineParkWorkspace {
  branch: string;
  headSha: string;
  /**
   * When the detach actually landed, not when it was planned. Absent means the
   * branch is still checked out in the slot, so the park had no workspace
   * effect yet. Same fact-versus-intent split as `slotFreedAt`.
   */
  detachedAt?: string;
  /**
   * Non-destructive WIP snapshot ref (`refs/farmslot/parked-wip/<runId>`) created
   * when a `free-slot` park captured uncommitted working-tree changes (ADR-075).
   */
  wipRef?: string;
  /** Commit SHA of the WIP snapshot commit created from a temporary index. */
  wipSha?: string;
  /** Base commit SHA (`HEAD`) the WIP snapshot was captured on top of; verified on restore. */
  baseSha?: string;
}

/**
 * A restore that put the run back into a DIFFERENT slot than the park freed.
 *
 * Written write-ahead, before the slot claim, for the same reason every other
 * park transition is: the re-home is two writes — the record's slot binding and
 * the slot row's owner — and a crash between them must leave the repair path a
 * marker saying which slot this record is now homed to. `repairRestoreSlotIntent`
 * reads `toSlotId`, never the journalled snapshot's `slotId`.
 *
 * `fromSlotId` is the slot the park freed, and it stays meaningful after the
 * re-home: the preserved workspace's detached HEAD is still sitting THERE, so
 * dispatch's detached-HEAD exemption keys on it rather than on the record's
 * current slot.
 */
export interface MachineParkRehome {
  /** The slot the park freed, whose successor made a same-slot restore impossible. */
  fromSlotId: string;
  /** The slot the restore re-bound the run into instead. */
  toSlotId: string;
  at: string;
  /** Why the original could not take the run back — the availability refusal, verbatim. */
  reason: string;
}

/**
 * The stages a freed-slot restore owes, in the order it owes them.
 *
 * Tracked as its own sequence rather than inferred from what the record happens
 * to look like. Occupancy, the detached branch, the lease states, and the
 * runner proof each record ONE stage's outcome, so reading them as a whole is a
 * guess: a restore that re-bound the slot and then died before re-creating the
 * pane looks, to an occupancy reader, exactly like a restore that never had to
 * touch the slot at all — and the retry then takes the ordinary path and fails
 * on a recovery handle nothing re-hosted.
 */
export const MACHINE_PARK_RESTORE_STAGES = [
  /** The slot row is bound to the run again. */
  'rebind',
  /** The preserved branch is back in the working tree at its recorded tip. */
  'reattach',
  /** Manifest capabilities and resources are held and running again. */
  'reacquire',
  /** The worker is back on its persisted session, and both attach targets say where. */
  'reload',
] as const;

export type MachineParkRestoreStage = (typeof MACHINE_PARK_RESTORE_STAGES)[number];

/**
 * How far the current restore attempt got, written around each stage.
 *
 * `attempting` is written BEFORE the stage runs and `completed` only after it
 * lands, so a crash anywhere inside a stage is visible as an unfinished stage
 * rather than as an absence. The write-ahead journal is kept until every stage
 * is in `completed`.
 */
export interface MachineParkRestoreProgress {
  /** The restore operation these stages belong to; a newer one starts over. */
  operationId: string;
  /** The stage currently being attempted, if any. Cleared when it completes. */
  attempting?: MachineParkRestoreStage;
  /** Stages proven complete, in the order they landed. */
  completed: MachineParkRestoreStage[];
  updatedAt: string;
}

/** Whether every stage a freed-slot restore owes has landed. */
export function machineParkRestoreComplete(
  progress: MachineParkRestoreProgress | undefined,
): boolean {
  if (!progress || progress.attempting) return false;
  return MACHINE_PARK_RESTORE_STAGES.every((stage) => progress.completed.includes(stage));
}

/**
 * Why the last restore attempt refused, kept on the record so a reconnecting
 * client sees the reason without replaying the RPC that produced it.
 *
 * A refusal is not a failure of the park: the record stays `parked`, its
 * decision stays pending, and the run can be restored again later or
 * cancelled. Cleared the moment a restore gets past the refusal.
 */
export interface MachineParkRestoreRefusal {
  /** A `MachineParkEligibilityCode`; carried as a string like every verdict code. */
  code: string;
  reason: string;
  at: string;
}

/** Actionable CI, PR review, or stacked-PR wakeup delta detected while a run is parked with 0 slots (ADR-075/ADR-077). */
export type DetachedWatchDeltaKind = 'ci-failed' | 'review-feedback' | 'restack' | 'retarget-base';

export interface DetachedWatchDelta {
  kind: DetachedWatchDeltaKind;
  summary: string;
  detectedAt: string;
  details?: string;
  /** Structured stacked-PR restack/retarget context when `kind` is `'restack'` or `'retarget-base'`. */
  restackContext?: import('../work-graph.js').StackedRestackContext;
}

/** Reload strategy used to restore a parked worker (ADR-075 Phase 2). */
export type MachineParkReloadTier = 'warm-session' | 'cold-continuation';

/** Write-ahead per-run record; persisted on Run before any release side effect. */
export interface MachineParkRecord {
  version: 1;
  operationId: string;
  previewId: string;
  runId: string;
  generation: number;
  restoredGeneration?: number;
  machine: string;
  slotId: string;
  mode: MachinePauseMode;
  phase: MachineParkPhase;
  prePauseStatus: RunStatus;
  prePauseCurrentStep: MachineParkCurrentStep | null;
  resourceManifest: MachineParkResourceManifest;
  recoveryHandle: MachinePauseRecoveryHandle | null;
  /** Slot intent decided at preview; absent means `retained`. */
  slotDisposition?: MachineParkSlotDisposition;
  /**
   * The workspace a freeing park detached, so the next occupant's prepare
   * cannot reset the parked run's branch. Written before slot ownership is
   * released; `restore` checks the branch back out at this exact tip.
   */
  preservedWorkspace?: MachineParkWorkspace;
  /**
   * When slot ownership was actually released, not merely intended. Set only
   * after the park stopped the runner and every manifest resource, so a partial
   * park never advertises a freed slot.
   *
   * Kept for the whole restore and cleared only when every restore stage has
   * landed, so it stays the marker of "this record owes a freed-slot restore".
   * OCCUPANCY is `slotReboundAt`, which lands earlier: the two are deliberately
   * separate, because a restore that re-bound the slot and then failed still
   * owes the rest of its stages.
   */
  slotFreedAt?: string;
  /**
   * ADR-080 B5: the slot row's `slot_epoch` when this park took effect. With
   * `slotId`, `runId` and `operationId` it keys the free, so a replayed or
   * stale free-slot intent cannot release a slot a later claim re-bound.
   */
  slotEpoch?: number;
  /** ADR-080 B5: when the residual check proved runner and resources stopped. */
  residualsVerifiedAt?: string;
  /**
   * When a restore re-bound the freed slot to this run, not merely intended
   * to. Written in the same write-ahead window that clears `slotFreedAt`, so a
   * crash between the slot claim and the record write is repairable. Survives
   * the restore as the note that this record's slot came back.
   */
  slotReboundAt?: string;
  /**
   * Set when a restore re-bound a DIFFERENT slot than the park freed, because
   * the original had been taken. `slotId` above already names the new slot —
   * this is the note that says it moved, and from where.
   */
  rehome?: MachineParkRehome;
  /**
   * How far the current restore attempt got. Absent until a freed-slot restore
   * starts, and the authority for what a retry still owes — never inferred from
   * whether the run currently occupies its slot.
   */
  restoreProgress?: MachineParkRestoreProgress;
  /**
   * Why the last restore attempt refused, when it refused without changing
   * anything. Absent once a restore gets past the refusal.
   */
  restoreRefusal?: MachineParkRestoreRefusal;
  /**
   * ADR-075: true when a restore encountered busy/pressure-held slots and was
   * automatically queued onto the dispatch queue's `restore` priority lane.
   */
  restorePending?: boolean;
  /** Dispatch queue item id tracking the deferred restore while `restorePending` is true. */
  restoreQueueItemId?: string;
  /** Trigger that requested the deferred restore. */
  restoreTrigger?: import('../dispatch.js').QueueRestoreTrigger;
  /**
   * ADR-075 Phase 2: true when a `ci-watching` run parked in `free-slot` mode
   * and handed CI/PR observation to the gateway's lightweight detached watcher
   * (0 physical slots held while waiting).
   */
  detachedCiWatch?: boolean;
  /** Repository (`owner/repo`) tracked by detached CI watch, when resolved. */
  detachedCiRepo?: string;
  /** PR number tracked by detached CI watch, when resolved. */
  detachedCiPrNumber?: number;
  /** PR URL tracked by detached CI watch, when available. */
  detachedCiPrUrl?: string;
  /** Latest actionable CI failure or review feedback detected while parked. */
  detachedWatchDelta?: DetachedWatchDelta;
  /** Tier used by the restore reload (`'warm-session'` vs `'cold-continuation'`). */
  reloadTier?: MachineParkReloadTier;
  /** Restore intent classification persisted before any selected batch member mutates. */
  restoreDisposition?: 'zero-effect' | 'effectful';
  /**
   * What the last restore attempt actually did to each manifest resource, in
   * the order it did it. Reset at the start of each attempt. Absent on records
   * written before restore recorded its effects.
   */
  restoreEffects?: MachineParkRestoreEffect[];
  /** Exact runner-native acknowledgement captured before orchestration resumes. */
  recoveryProof?: {
    sessionId: string;
    live: true;
    acknowledgement: {
      /**
       * How the worker was proven back.
       *
       * `structured` — the restore relaunched the session and the runner
       * acknowledged the continuation prompt: a turn was delivered and started.
       *
       * `adopted` — the worker was ALREADY running this run's persisted session
       * when the restore reached it, so nothing was relaunched and no turn was
       * delivered. The evidence is the structured live-binding check, not a
       * prompt acknowledgement, and the two must be distinguishable: a consumer
       * with only `source` to go on cannot tell a delivered turn from an
       * inherited one.
       */
      kind: 'structured' | 'adopted';
      source: string;
      reason: string;
      /** Present only for `structured`; an adopted worker started no turn. */
      turnToken?: string;
    };
    acceptedAt: string;
  };
  errors: MachineParkError[];
  residuals: MachineParkResiduals;
  createdAt: string;
  updatedAt: string;
  parkedAt?: string;
  restoredAt?: string;
  cancelledAt?: string;
}
