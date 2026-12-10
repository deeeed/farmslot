import { cancelledRunSlotChoices, type SlotStatus } from '@farmslot/protocol';

export type CancelledRunHoldSlotSlice = Pick<
  SlotStatus,
  'slot' | 'lifecycle' | 'phase' | 'currentRunId' | 'heldReason'
>;

/**
 * Narrow selector slice for `RunDetailScreen`: returns only the 5 hold-relevant primitive fields
 * for the run's held slot when the run is cancelled and actionable, or `null` otherwise.
 * Paired with Zustand `useShallow`, unrelated slot heartbeats never re-render Run Detail.
 */
export function selectCancelledRunHoldSlot(
  slots: readonly SlotStatus[] | undefined,
  runId: string,
  slotId?: string | null,
  enabled = true,
): CancelledRunHoldSlotSlice | null {
  if (!enabled || !slots?.length || !runId) return null;
  const match = slots.find(
    (candidate) =>
      candidate.currentRunId === runId || (Boolean(slotId) && candidate.slot === slotId),
  );
  if (!match || match.lifecycle !== 'held' || match.phase !== 'occupied') return null;
  return {
    slot: match.slot,
    lifecycle: match.lifecycle,
    phase: match.phase,
    currentRunId: match.currentRunId,
    heldReason: match.heldReason,
  };
}

/**
 * The cancelled run's slot release Run Detail offers. Releasing is a write, so only run.get's
 * own run, while actions may run on it (`runActionable`), decides it; a list row never does.
 */
export function offeredSlotRelease(
  run: Parameters<typeof cancelledRunSlotChoices>[0],
  slots: Parameters<typeof cancelledRunSlotChoices>[1],
  runActionable: boolean,
) {
  return runActionable ? cancelledRunSlotChoices(run, slots) : null;
}
