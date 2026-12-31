import type { SlotManualReservation, SlotStatus } from '../contracts/slots.js';

import type { NativeApprovalMode, NativeSessionInfo } from './native-session.js';

export interface SlotClaimManualParams {
  slotId: string;
  /** Optional pre-created session id; when omitted the gateway spawns a standalone native session atomically. */
  sessionId?: string;
  /** Execution node override when binding a pre-created sessionId; otherwise derived from slot locality. */
  executionNodeId?: string;
  /** Runner for the spawned native session (defaults to slot/project runner or 'claude'). */
  runner?: string;
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
  approvalMode?: NativeApprovalMode;
  /** Friendly alias for the spawned standalone session (defaults to slotId when omitted). */
  name?: string;
  note?: string;
}

export interface SlotClaimManualResult {
  slotId: string;
  reservation: SlotManualReservation;
  session?: NativeSessionInfo;
}

export interface SlotReleaseManualParams {
  slotId: string;
  /** Optional guard refusing release if another session currently holds the reservation. */
  expectedSessionId?: string;
  /** When true, delegates to `slot.release` to park/reset dirty working trees. */
  delegateRelease?: boolean;
  /** Also stops the slot's resources (simulator, dev server, browser) before the reset. */
  forceReset?: boolean;
  keepWork?: boolean;
  keepWarm?: boolean;
}

export interface SlotReleaseManualResult {
  released: boolean;
  slotId: string;
  reason?: string;
  /** True when release was refused because the slot repo has uncommitted changes or non-idle branch state. */
  dirty?: boolean;
  dirtyDetail?: string;
}

/** True when a slot carries an active manual session reservation. */
export function hasManualReservation(
  slot: Pick<SlotStatus, 'manualReservation'> | null | undefined,
): boolean {
  return Boolean(slot?.manualReservation?.sessionId);
}

/**
 * Strict precondition for launching a new manual session from `#fleet`:
 * slot must be enabled, `ready`, not working, not owned by a run, and not manually reserved.
 */
export function isSlotEligibleForManualSession(
  slot: Pick<
    SlotStatus,
    'lifecycle' | 'enabled' | 'currentRunId' | 'manualReservation' | 'agent' | 'missingFromPool'
  >,
): boolean {
  return (
    !slot.missingFromPool &&
    slot.enabled !== false &&
    slot.lifecycle === 'ready' &&
    !slot.currentRunId &&
    !slot.manualReservation &&
    slot.agent !== 'working'
  );
}
