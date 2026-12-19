import type { Run } from '@farmslot/protocol';

import { readSlotRow, SLOT_PHASE_RELEASING } from '../core/index.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { withRunTransition } from './transition-coordinator.js';

export function isCancelledSlotHolder(
  holderId: string | null | undefined,
  requesterId: string,
): boolean {
  return !!holderId && holderId !== requesterId && getRun(holderId)?.status === 'cancelled';
}

/**
 * Cancel preserves replay until a new selection explicitly needs its slot (the requesting run's
 * id), or automatic reclaim ends a hold that keeps no unmerged work (its reason). `unchanged`
 * answers, once this owns the run's transition, whether that still holds.
 */
export async function reclaimCancelledSlot(
  slotId: string,
  by: string | { reason: 'expired' | 'merged'; unchanged: () => Promise<boolean> },
): Promise<boolean> {
  const requestingRunId = typeof by === 'string' ? by : undefined;
  const claim = typeof by === 'string' ? { byRunId: by } : { reason: by.reason };
  const row = await readSlotRow(slotId);
  const holderId = row?.current_run_id;
  if (typeof holderId !== 'string' || holderId === requestingRunId) return false;
  return withRunTransition(holderId, async () => {
    const holder = getRun(holderId);
    const current = await readSlotRow(slotId);
    if (
      !holder ||
      holder.status !== 'cancelled' ||
      holder.slotId !== slotId ||
      current?.current_run_id !== holderId ||
      current.phase === SLOT_PHASE_RELEASING ||
      current.handoff_run_id ||
      (requestingRunId && getRun(requestingRunId)?.status === 'cancelled')
    )
      return false;
    const { reconcileSlotSnapshotWriteFences } = await import('../review/snapshot-write-fence.js');
    await reconcileSlotSnapshotWriteFences(slotId);
    if (typeof by !== 'string' && !(await by.unchanged())) return false;
    const { defaultCancelCollaborators } = await import('./cancel-transition.js');
    const cleanup = defaultCancelCollaborators({ keepForReplay: false });
    // Persist refusal before making the slot available, so a crash cannot let an
    // old replay adopt a checkout that a successor has already prepared.
    const preserved = updateRun(holderId, {
      slotReclaimed: { slotId, ...claim, at: new Date().toISOString() },
    });
    await persistRunNow(preserved, 'cancelled slot reclaimed');
    // A refused cleanup may finish later through occupied-slot recovery. Keep
    // the reclaim identity so that recovery cannot free an unprotected checkout.
    await cleanup.releaseCapabilities(holder);
    const result = await cleanup.releaseSlot(holder);
    if (result?.skipped)
      throw new Error(`Cancelled slot ${slotId} cleanup refused: ${result.skipped}`);
    const released = await readSlotRow(slotId);
    if (released?.current_run_id === holderId || released?.cleanup_run_id === holderId)
      return false;
    return true;
  });
}

export function cancelledSlotReplayRefusal(
  run: Pick<Run, 'id' | 'status' | 'slotReclaimed'>,
): string | null {
  const reclaimed = run.slotReclaimed;
  if (run.status !== 'cancelled' || !reclaimed) return null;
  const by = reclaimed.byRunId
    ? `by run ${reclaimed.byRunId}`
    : reclaimed.reason === 'merged'
      ? 'automatically after its work merged'
      : 'automatically after its replay hold expired';
  return `Cancelled run ${run.id} cannot replay: slot ${reclaimed.slotId} was reclaimed ${by} at ${reclaimed.at}. The run record and evidence are preserved.`;
}
