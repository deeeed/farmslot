import type { ResourceType } from '../resources.js';
import type { RuntimeCapabilityProofRequirement } from '../runtime-capabilities.js';

export type MachinePauseMode = 'orchestration' | 'release';

/** Durable checkpoints used to resume an interrupted park/restore operation. */
export type MachineParkPhase =
  | 'intent-persisted'
  | 'orchestration-pausing'
  | 'orchestration-paused'
  | 'runner-stopping'
  | 'runner-stopped'
  | 'resources-stopping'
  | 'parked'
  | 'resources-restoring'
  | 'runner-reloading'
  | 'orchestration-resuming'
  | 'restored'
  | 'cancelling'
  | 'partial'
  | 'failed'
  | 'cancelled';

export type MachineParkResourcePhase =
  | 'observed-running'
  | 'stopping'
  | 'stopped'
  /** Left running on purpose because the catalog says releasing never stops it, and verified still running at settle. */
  | 'retained'
  | 'restoring'
  | 'restored'
  | 'failed';

export type MachineParkCapabilityLeaseState =
  | 'held'
  | 'releasing'
  | 'released'
  | 'reacquiring'
  | 'reacquired'
  | 'failed';

export interface MachineParkCapabilityLease {
  leaseId: string;
  /** Lease created when restore reacquires this capability; differs from the released lease id. */
  restoredLeaseId?: string;
  capabilityId: string;
  state: MachineParkCapabilityLeaseState;
  parameters: Record<string, unknown>;
  proofRequirement: RuntimeCapabilityProofRequirement;
  ownerFamilyId?: string;
  /** Optional provider-resource association; leases remain first-class manifest entries. */
  resourceId?: string;
  /**
   * ADR-075 Phase 2: true when this lease was released with `keepWarm: true`
   * because eligible same-project work is queued on the same machine under normal pressure.
   */
  warmAffinityRetained?: boolean;
  error?: string;
}

/** Parking's factual disposition for one manifest resource. */
export type MachineParkResourceReleaseEffect = 'stop' | 'retain';

/** One resource that was observed running when release-pause intent was captured. */
export interface MachineParkResource {
  resourceId: string;
  label: string;
  type: ResourceType;
  observedStatus: 'running';
  phase: MachineParkResourcePhase;
  /**
   * What parking does to this resource, resolved from the project catalog's
   * affected-resource metadata. `stop` shuts it down and restore boots it back;
   * `retain` leaves it running and restore only verifies it never stopped.
   * Absent on records journalled before the metadata existed; read it as `stop`.
   */
  releaseEffect?: MachineParkResourceReleaseEffect;
  /**
   * ADR-075 Phase 2: true when `releaseEffect: 'retain'` was promoted due to
   * same-project queued work on the same machine under normal pressure.
   */
  warmAffinityRetained?: boolean;
  capabilityLeaseIds: string[];
  stoppedAt?: string;
  restoredAt?: string;
  error?: string;
}

/** What restore did to one resource, emitted by the code path that did it. */
export type MachineParkRestoreAction = 'verified' | 'booted' | 'stopped' | 'skipped';

/**
 * One lifecycle effect a restore performed, recorded as fact rather than
 * inferred from the absence of an error. A successful boot leaves no error
 * behind, so "no boot error" can never prove no boot happened; this can.
 */
export interface MachineParkRestoreEffect {
  resourceId: string;
  action: MachineParkRestoreAction;
  /** Gateway clock, when the effect was performed or observed. */
  at: string;
  /** False when the action failed, or when it happened and should not have. */
  ok: boolean;
  reason?: string;
}

export interface MachineParkResourceManifest {
  capturedAt: string;
  resources: MachineParkResource[];
  capabilityLeases: MachineParkCapabilityLease[];
}

/**
 * What a release-mode park does with the run's slot.
 *
 * `retained` keeps the slot bound to the parked run (machine-wide pause of a
 * monitoring or CI-watching run). `freed` releases slot ownership so dispatch
 * can select it while the run stays parked at its operator wait — the park
 * record, not the slot row, is then the authority for the run's slot binding.
 * Absent on records written before slot freeing existed; treat as `retained`.
 */
export type MachineParkSlotDisposition = 'retained' | 'freed';

/**
 * Machine-pause eligibility codes that clients and the Gateway share. Every
 * other code stays private to the Gateway verdict; these are the gate-park
 * contract added by the free-slot-at-an-operator-wait decision.
 */
export const MachineParkEligibilityCodes = {
  /** A gate-held publication run may be released and its slot freed. */
  eligibleGateRelease: 'ELIGIBLE_GATE_RELEASE_PAUSE',
  /** The run's runner declares no graceful stop plus persisted session reload. */
  runnerReloadUnsupported: 'RUNNER_RELOAD_UNSUPPORTED',
  /** A gate-held run can only be parked in release mode; orchestration-only would strand its gate. */
  gateParkRequiresRelease: 'GATE_PARK_REQUIRES_RELEASE',
  /**
   * The record freed its slot, so the operation asked for cannot act on the
   * run until a restore has put it back. Not a refusal of restore itself:
   * `machine.pause.restore` and gate resolution both drive that restore.
   */
  freedSlotRestoreRequired: 'FREED_SLOT_RESTORE_REQUIRED',
  /**
   * Restore refused: the original slot is no longer free AND no other slot on
   * the machine could take the run instead. The record stays parked and its
   * decision stays pending, so the run can be restored later or cancelled.
   *
   * Kept as the refusal for the case where re-homing was not even attempted —
   * the runner cannot carry its session across working directories, or the
   * record has no preserved workspace to re-home. When a re-home WAS attempted
   * and every candidate failed a proof, `RESTORE_NO_REHOME_TARGET` says so.
   */
  restoreSlotTaken: 'RESTORE_SLOT_TAKEN',
  /**
   * The original slot was taken, so the restore will put the run into a
   * DIFFERENT free slot on the same machine. An eligible verdict, not a
   * refusal: the Gateway picked the target through the same dispatch scoring
   * that picks a slot for a new run, and the preview names it so the operator
   * sees where the run is going before answering the gate.
   */
  restoreRehomed: 'ELIGIBLE_FREED_SLOT_REHOME',
  /**
   * Re-home refused: the run's runner scopes its persisted session by working
   * directory, so the session recorded under the original slot's workspace
   * could not be resumed from another slot's. Fails closed — a reload that
   * silently started a FRESH conversation would lose the run's whole context
   * while reporting a successful restore.
   */
  restoreRehomeSessionNotPortable: 'RESTORE_REHOME_SESSION_NOT_PORTABLE',
  /**
   * Re-home refused: the original slot is taken and no other slot on the
   * machine passed every read-only eligibility proof. Distinct from
   * `RESTORE_SLOT_TAKEN`: a re-home WAS attempted, so the operator knows the
   * machine has no home for this run rather than that the feature declined to
   * look.
   */
  restoreNoRehomeTarget: 'RESTORE_NO_REHOME_TARGET',
  /**
   * Restore refused: the preserved branch cannot be checked back out — the
   * successor left uncommitted work in the tree, or the branch no longer sits
   * at the tip the park detached from.
   */
  restoreWorkspaceUnavailable: 'RESTORE_WORKSPACE_UNAVAILABLE',
  /**
   * Restore refused: the persisted runner session could not be reloaded with a
   * structured acknowledgement, so nothing may claim the worker is back.
   */
  restoreRunnerReloadFailed: 'RESTORE_RUNNER_RELOAD_FAILED',
  /**
   * The restore had to re-present the gate because its engine loop had exited,
   * so the decision the operator answered is no longer the live one.
   */
  restoreGateReplayed: 'RESTORE_GATE_REPLAYED',
  /**
   * Freeing the slot would expose the run's workspace to the next occupant's
   * prepare, and its branch tip could not be preserved first.
   */
  workspaceNotPreservable: 'WORKSPACE_NOT_PRESERVABLE',
  /** A gate park is in flight for this run; its gate cannot be resolved yet. */
  gateParkInFlight: 'GATE_PARK_IN_FLIGHT',
  /**
   * The runner liveness probe exceeded its fixed budget before it could say
   * whether the worker is alive. Distinct from `RUNNER_RELOAD_UNSUPPORTED` and
   * from the gateway's generic recovery-handle refusal: nothing was decided
   * about this runner's capability, so the operator's own retry is the answer.
   * `details.probeBudgetMs` carries the budget that elapsed.
   */
  runnerLivenessProbeTimeout: 'RUNNER_LIVENESS_PROBE_TIMEOUT',
  /**
   * The machine-pause preview digest moved between preview and execute, so the
   * batch the operator reviewed is no longer the batch that would run. A race,
   * not a verdict about the run: previewing again resolves it.
   */
  machinePausePreviewStale: 'MACHINE_PAUSE_PREVIEW_STALE',
} as const;

export type MachineParkEligibilityCode =
  (typeof MachineParkEligibilityCodes)[keyof typeof MachineParkEligibilityCodes];

/**
 * Structured facts behind an eligibility verdict, for the codes that have one.
 *
 * The reason string is prose for an operator; anything a client or a validation
 * harness has to BRANCH on belongs here instead, so nobody has to parse the
 * sentence back apart to recover a number the gateway already knew.
 */
export interface MachinePauseEligibilityDetails {
  /** Budget the runner liveness probe exhausted (`RUNNER_LIVENESS_PROBE_TIMEOUT`). */
  probeBudgetMs?: number;
}
