// release-owner-refusal.ts: whose run still owns a slot a release would tear down.
import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isStaleReceiptSendBackHold,
  isTerminalRunStatus,
  PipelineSteps,
  refusedCompletionStep,
  type SlotReleaseParams,
} from '@farmslot/protocol';

import type { SlotCloseFence } from '../../core/slot-status-row.js';
import { manualReservationFromRow } from '../../fleet/manual-reservation.js';
import { isRunArchiving } from '../../run-lifecycle/archive-fence.js';
import { checkoutFenceRefusal } from '../../run-lifecycle/lead-close-fence.js';
import { runAsRecorded } from '../../runs/store.js';

import type { SlotReleaseOptions } from './release.js';

/** The slot row fields that name the runs holding it. */
type SlotOwnerRow =
  | { current_run_id?: unknown; cleanup_run_id?: unknown; close_fence?: SlotCloseFence | null }
  | null
  | undefined;
const runId = (value: unknown) => (typeof value === 'string' && value ? value : null);

/**
 * Why the run holding `slot` keeps it from this release, or null when the release may proceed.
 * Reads the run as recorded: a failure still being written does not yet free its slot.
 * A failed release whose stop was unconfirmed leaves its run only as `cleanup_run_id`.
 */
export function releaseOwnerRefusal(
  slot: SlotOwnerRow,
  archivedTerminal: boolean,
  params: SlotReleaseParams,
  options?: SlotReleaseOptions,
): string | null {
  const owner = runId(slot?.current_run_id);
  // Whoever owns the slot: the close's cleanup command may still be changing the checkout.
  if (slot?.close_fence) return checkoutFenceRefusal(params.slotId, slot.close_fence);
  // Refused before anything is stopped: the engine's own send-back still owns this hold, and its
  // Close is refused until the engine hands it to a person (ADR-065 Amendment 15).
  const named = owner ?? runId(slot?.cleanup_run_id);
  const namedRun = named && params.forceReset === true ? runAsRecorded(named) : undefined;
  if (namedRun && params.expectedRunId === named && isStaleReceiptSendBackHold(namedRun))
    return `Slot ${params.slotId} is retained by run ${named}, whose result the engine is still sending back to its worker; discard it once it asks for a decision, or cancel the run`;
  if (!owner || (params.forceReset === true && params.expectedRunId === owner)) return null;
  const live = runAsRecorded(owner);
  // A refused COMPLETE/FINALIZE prerequisite is terminal but keeps its checkout
  // for a completion replay. An epoch-pinned release frees only a replay's own
  // fresh claim, never the retained one, so only that rollback may pass. A
  // restart is no exception: its run may have failed that way mid-replay.
  if (live && isHeldForResultDecision(live) && options?.expectedSlotEpoch === undefined)
    return `Slot ${params.slotId} is retained by run ${owner}, which waits for a result decision; send it back, accept or close it, or discard this workspace through slot.release RPC with forceReset:true and expectedRunId:${owner}`;
  if (live && isCompletionPrerequisiteFailure(live) && options?.expectedSlotEpoch === undefined)
    return `Slot ${params.slotId} is retained by run ${owner}, whose ${refusedCompletionStep(live)?.name === PipelineSteps.REVIEW ? 'review failed before judging its frozen output; replay its review' : 'completion prerequisite failed; replay its completion'}, or explicitly discard this workspace through slot.release RPC with forceReset:true and expectedRunId:${owner}`;
  if (options?.restartRunId === owner) return null;
  // Archive already fenced a settled blocked run against replay before invoking
  // its owner-bound release. An ordinary release cannot borrow that authority.
  if (params.expectedRunId === owner && live?.status === 'blocked' && isRunArchiving(owner))
    return null;
  if (live ? isTerminalRunStatus(live.status) : archivedTerminal) return null;
  return live
    ? `Slot ${params.slotId} is held by non-terminal run ${owner}; finish it or use farmslot run cancel ${owner} before release`
    : `Slot ${params.slotId} is held by missing run ${owner}; restore its run record or explicitly discard this named workspace through slot.release RPC with forceReset:true and expectedRunId:${owner}`;
}

/** Why a release bound to one use of the slot must leave it alone: that use has ended. */
export function endedUseRefusal(
  slot: Readonly<Record<string, unknown>>,
  { slotId }: SlotReleaseParams,
  options?: SlotReleaseOptions,
): string | null {
  const { expectedSlotEpoch: epoch, expectedManualSession: session } = options ?? {};
  if (epoch !== undefined && (Number(slot.slot_epoch) || 0) !== epoch)
    return `Slot ${slotId} moved past epoch ${epoch}`;
  // A release clears the reservation without a new epoch, which only a claim starts.
  if (session !== undefined && manualReservationFromRow(slot)?.sessionId !== session)
    return `Slot ${slotId} is no longer reserved by session ${session}`;
  return null;
}
