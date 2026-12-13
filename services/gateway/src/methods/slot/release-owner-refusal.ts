// release-owner-refusal.ts: whose run still owns a slot a release would tear down.
import {
  isCompletionPrerequisiteFailure,
  isHeldForResultDecision,
  isStaleReceiptSendBackHold,
  isTerminalRunStatus,
  type SlotReleaseParams,
} from '@farmslot/protocol';

import { isRunArchiving } from '../../run-lifecycle/archive-fence.js';
import { getRun } from '../../runs/store.js';

import type { SlotReleaseOptions } from './release.js';

/** Why `owner` keeps the slot from this release, or null when the release may proceed. */
export function releaseOwnerRefusal(
  owner: string | null,
  archivedTerminal: boolean,
  params: SlotReleaseParams,
  options?: SlotReleaseOptions,
): string | null {
  if (!owner) return null;
  const live = getRun(owner);
  const namedDiscard = params.forceReset === true && params.expectedRunId === owner;
  // Refused before anything is stopped: the engine's own send-back still owns this hold, and its
  // Close is refused until the engine hands it to a person (ADR-065 Amendment 15).
  if (namedDiscard && live && isStaleReceiptSendBackHold(live))
    return `Slot ${params.slotId} is retained by run ${owner}, whose result the engine is still sending back to its worker; discard it once it asks for a decision, or cancel the run`;
  if (namedDiscard) return null;
  // A refused COMPLETE/FINALIZE prerequisite is terminal but keeps its checkout
  // for a completion replay. An epoch-pinned release frees only a replay's own
  // fresh claim, never the retained one, so only that rollback may pass. A
  // restart is no exception: its run may have failed that way mid-replay.
  if (live && isHeldForResultDecision(live) && options?.expectedSlotEpoch === undefined)
    return `Slot ${params.slotId} is retained by run ${owner}, which waits for a result decision; send it back, accept or close it, or discard this workspace through slot.release RPC with forceReset:true and expectedRunId:${owner}`;
  if (live && isCompletionPrerequisiteFailure(live) && options?.expectedSlotEpoch === undefined)
    return `Slot ${params.slotId} is retained by run ${owner}, whose completion prerequisite failed; replay its completion, or explicitly discard this workspace through slot.release RPC with forceReset:true and expectedRunId:${owner}`;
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
