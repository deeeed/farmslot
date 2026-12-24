import {
  blockedWorkerRecoveryStep,
  isGateParkInFlightOrFreed,
  type Run,
  type RunStatus,
  SLOT_LIFECYCLE,
  type SlotLifecycle,
  type SlotPhase,
  type SlotStatus,
  TERMINAL_RUN_STATUSES,
} from '@farmslot/protocol';

import {
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASING_SINCE,
} from '../../core/index.js';
import {
  isManualReservationActive,
  manualReservationFromRow,
} from '../../fleet/manual-reservation.js';
import { registeredSlotRefusal } from '../../fleet/registered-machines.js';

type SlotClaimStatus = Readonly<
  Partial<Pick<SlotStatus, 'manualReservation'>> & {
    lifecycle?: SlotLifecycle | (string & {}) | null;
    phase?: SlotPhase | (string & {});
    manual_reservation?: unknown;
  }
>;

/** The teardown hold a finished run leaves while another run on its slot is still active. */
export function activeRunOnSlotReason(runId: string): string {
  return `Another active run ${runId} uses this slot`;
}

/** A run that may inherit its parent's warm worker, and with it the parent's slot. */
export type WarmChildClaimant = Pick<
  Run,
  'id' | 'status' | 'slotId' | 'parentRunId' | 'engineState'
> &
  Partial<Pick<Run, 'steps'>>;

/**
 * A warm child before its own claim: the row still names its parent, as owner or as the
 * owner of a pending cleanup. The child's steps before dispatch do not hold this row yet;
 * once its dispatch is done, the row must name the child.
 */
export function warmChildAwaitsParentRow(
  run: WarmChildClaimant,
  row: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!row || !run.parentRunId || !run.engineState?.flags?.warmSessionReuse) return false;
  if (run.steps?.some((step) => step.name === 'dispatch' && step.status === 'done')) return false;
  if (TERMINAL_RUN_STATUSES.includes(run.status as RunStatus) || row.slot !== run.slotId)
    return false;
  if (row.current_run_id === run.id) return false;
  if (row.handoff_run_id && row.handoff_run_id !== run.id) return false;
  return (
    row.current_run_id === run.parentRunId ||
    (!row.current_run_id && row.cleanup_run_id === run.parentRunId)
  );
}

/**
 * The hold the parent's cleanup wrote only because this warm child was already active
 * (`activeRunOnSlotReason`). The parent stopped nothing for it, so the child may claim it.
 */
export function parentHoldForWarmChild(
  row: Readonly<Record<string, unknown>> | null | undefined,
  run: WarmChildClaimant,
): boolean {
  return Boolean(
    row &&
    row.lifecycle === 'held' &&
    row.phase === 'occupied' &&
    !row.current_run_id &&
    row[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true &&
    !row[SLOT_RELEASING_SINCE] &&
    !row.cleanup_release_token &&
    !row.workspace_recovery &&
    row.held_reason === activeRunOnSlotReason(run.id) &&
    warmChildAwaitsParentRow(run, row),
  );
}

/** The hold fields a claim of the parent's hold clears with ownership. */
export const PARENT_HOLD_CLAIM_FIELDS = { held_reason: null, cleanup_run_id: null } as const;

/**
 * Refuse CAS claims during teardown or while retained workspace occupants
 * hold the slot. A stale fleet selection must not overwrite either protection.
 * The parent's hold for its warm child does not refuse that child.
 */
export function slotClaimBlockedByRelease(
  slot: SlotClaimStatus,
  claimant?: WarmChildClaimant,
): 'occupied' | 'releasing' | null {
  if (slot.lifecycle === 'held' && slot.phase === 'occupied')
    return claimant && parentHoldForWarmChild(slot, claimant) ? null : 'occupied';
  if (isManualReservationActive(slot)) return 'occupied';
  return slot.phase === SLOT_PHASE_RELEASING ? 'releasing' : null;
}

interface SlotOwnerRun {
  status: string;
  park?: Run['park'];
  steps?: Run['steps'];
}

function hasBlockedWorker(run: SlotOwnerRun | undefined): boolean {
  return Boolean(
    run?.status === 'blocked' &&
    run.steps &&
    blockedWorkerRecoveryStep({ status: run.status, steps: run.steps }),
  );
}

/**
 * Claim exclusivity: an existing owner blocks the claim unless it is the
 * claiming run itself, or a run that no longer exists / has gone terminal.
 * Shared by find-slot selection and the ci-watch replay reclaim so the rule
 * cannot drift between writers.
 */
export function slotClaimBlockedByLiveOwner(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  ownerRunLookup: (id: string) => SlotOwnerRun | undefined,
): string | null {
  const owner = typeof slot.current_run_id === 'string' ? slot.current_run_id : '';
  if (!owner || owner === runId) return null;
  const ownerRun = ownerRunLookup(owner);
  if (
    !ownerRun ||
    (TERMINAL_RUN_STATUSES.includes(ownerRun.status as RunStatus) && !hasBlockedWorker(ownerRun))
  ) {
    return null;
  }
  return `slot is claimed by live run ${owner}`;
}

/**
 * What a terminal (failed/blocked) run may do to its slot: full reset only
 * when it owns the slot AND no other run holds a handoff reservation; an
 * owner with a pending foreign reservation releases ownership but keeps the
 * reservation (the incoming nudge's delivery is mid-flight — clearing it
 * would strand that run after its prompt already landed); a run that merely
 * held a reservation clears just that reservation (the prior owner's worker
 * is still running and must not be marked ready); a run named nowhere on the
 * slot touches nothing.
 */
export function failedRunSlotCleanup(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  ownerRunLookup: (id: string) => SlotOwnerRun | undefined,
  options: {
    /**
     * The run blocked because it declined to replace the slot's live retained
     * worker (a retained-session handoff hold). That worker is the thing being
     * preserved for the operator, so a reservation holder only clears its
     * reservation even when the recorded owner is already terminal: escalating
     * to a reset would tear the worker down and publish the slot ready.
     */
    preserveRetainedWorker?: boolean;
  } = {},
): 'reset' | 'release-keep-handoff' | 'clear-reservation' | 'none' {
  // ADR-054 `free-slot`: a gate-parked run's slot is never this cleanup's to
  // take. In flight, the run still owns the row, so the plan below would read
  // 'reset' and publish the slot ready while resources are still stopping and
  // the parked branch may still be checked out — dispatch could then prepare
  // over it, and the park's own release CAS would fail. Once freed, the row
  // belongs to a successor and resetting it would tear down that run's work.
  // Decided here, in the shared plan, so every failure path inherits it.
  const failing = ownerRunLookup(runId);
  if (failing && isGateParkInFlightOrFreed(failing)) return 'none';
  const owner = typeof slot.current_run_id === 'string' ? slot.current_run_id : '';
  const reserved = typeof slot.handoff_run_id === 'string' ? slot.handoff_run_id : '';
  if (owner === runId) {
    // A worker waiting for an answer still owns its checkout and live session.
    // Releasing it here lets dispatch prepare over the uncommitted fix before
    // fleet reconciliation restores the blocked run's lease.
    if (hasBlockedWorker(failing)) return 'none';
    return reserved && reserved !== runId ? 'release-keep-handoff' : 'reset';
  }
  if (reserved === runId) {
    if (options.preserveRetainedWorker) return 'clear-reservation';
    // The reservation holder is the sanctioned successor: when the recorded
    // owner is missing or terminal (fresh reuse terminalizes it before the
    // teardown that then failed), nobody else will ever tear this slot down —
    // a bare reservation clear would strand it busy under a dead owner, or
    // leak the preserved worker on an unowned row. Only a LIVE owner keeps
    // the slot, in which case just the reservation is cleared.
    const ownerRun = owner ? ownerRunLookup(owner) : undefined;
    const ownerLive =
      ownerRun != null && !TERMINAL_RUN_STATUSES.includes(ownerRun.status as RunStatus);
    return ownerLive ? 'clear-reservation' : 'reset';
  }
  return 'none';
}

export function assertAllowedSlotSelection(run: Pick<Run, 'allowedSlots'>, slotId: string): void {
  if (run.allowedSlots?.length && !run.allowedSlots.includes(slotId)) {
    throw new Error(`Picked slot '${slotId}' is not in the allowed slot list; pick a slot again`);
  }
}

/**
 * Eligibility gate for an operator-picked slot id (decision-card 'pick'):
 * selectionData is unconstrained, so the id must resolve to a live pool
 * member of the run's project that dispatch may target — never a
 * missingFromPool ghost, a disabled slot, another project's slot, or a
 * manual/disabled lifecycle. Busy/reserved refusal stays with the claim CAS.
 */
export function pickedSlotIneligibility(
  slot:
    | (Pick<
        SlotStatus,
        'enabled' | 'lifecycle' | 'missingFromPool' | 'project' | 'manualReservation'
      > &
        Partial<Pick<SlotStatus, 'slot'>>)
    | undefined,
  project: string,
): string | null {
  if (!slot) return 'not in the fleet';
  if (slot.missingFromPool) return 'missing from the pool';
  if (slot.project !== project) return `belongs to project '${slot.project}'`;
  const ownerOnly = slot.slot ? registeredSlotRefusal(slot.slot) : null;
  if (ownerOnly) return ownerOnly;
  if (!slot.enabled) return 'disabled in the pool';
  if (slot.manualReservation)
    return `reserved by manual session '${slot.manualReservation.sessionId}'`;
  if (slot.lifecycle === SLOT_LIFECYCLE.disabled || slot.lifecycle === SLOT_LIFECYCLE.manual) {
    return `lifecycle is '${slot.lifecycle}'`;
  }
  return null;
}

/**
 * Handoff reservation: an operator-approved nudge takeover reserves the slot
 * for exactly one incoming run across the delivery window (ownership stays
 * with the prior run until nudgeDispatch's post-delivery handoff). Any other
 * claim — including a second takeover — must refuse a foreign reservation,
 * or two nudges could deliver to the same worker and split-brain it.
 */
export function slotClaimBlockedByHandoff(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
): string | null {
  const reserved = typeof slot.handoff_run_id === 'string' ? slot.handoff_run_id : '';
  if (!reserved || reserved === runId) return null;
  return `slot is reserved for handoff to run ${reserved}`;
}

/**
 * Everything that refuses an ordinary (non-takeover) claim, first match wins,
 * with the holder spelled out. The find-slot claim CAS and its refusal message
 * both read this, so a new blocker cannot reach one and miss the other.
 */
export function slotClaimBlocker(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  ownerRunLookup: (id: string) => { status: string } | undefined,
): {
  kind: 'releasing' | 'occupied' | 'handoff' | 'live-owner';
  detail: string;
  /** A failed workspace recovery holds the slot: only `slot refresh --recover` resumes it. */
  pendingRecovery?: true;
} | null {
  const manual = manualReservationFromRow(slot);
  if (manual) {
    return {
      kind: 'occupied',
      detail: `reserved by manual session ${manual.sessionId}${manual.note ? ` (${manual.note})` : ''}`,
    };
  }
  const release = slotClaimBlockedByRelease(slot);
  if (release === 'releasing') {
    const since = slot[SLOT_RELEASING_SINCE];
    return {
      kind: 'releasing',
      detail: `release in progress since ${typeof since === 'string' ? since : 'an unknown time'}`,
    };
  }
  if (release === 'occupied') {
    const reason = slot.held_reason;
    return {
      kind: 'occupied',
      detail: typeof reason === 'string' ? reason : 'no reason recorded',
      ...(slot.workspace_recovery ? { pendingRecovery: true as const } : {}),
    };
  }
  const handoff = slotClaimBlockedByHandoff(slot, runId);
  if (handoff) return { kind: 'handoff', detail: handoff };
  const owner = slotClaimBlockedByLiveOwner(slot, runId, ownerRunLookup);
  if (!owner) return null;
  const status = ownerRunLookup(String(slot.current_run_id))?.status;
  return { kind: 'live-owner', detail: `${owner} (${status})` };
}

/**
 * Error code carried by refused slot claims — the thrower never owned the
 * slot, so failure handling must not reset it.
 */
export const SLOT_CLAIM_REFUSED_CODE = 'SLOT_CLAIM_REFUSED';

export function isSlotClaimRefusedError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === SLOT_CLAIM_REFUSED_CODE
  );
}
