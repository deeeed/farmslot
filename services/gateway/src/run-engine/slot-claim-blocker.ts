import type { Run } from '@farmslot/protocol';

import type { slotClaimBlocker } from '../dispatch/index.js';

export type SlotHistoryRun = Pick<
  Run,
  'id' | 'status' | 'slotId' | 'slotTeardownSkipped' | 'statusChangedAt' | 'steps'
>;

/**
 * The blocker as the operator needs it. An occupancy hold row keeps only its
 * reason; the run that left it recorded the same reason as
 * `slotTeardownSkipped`, so name that run (one that actually bound the slot,
 * not a run refused before claiming whose census saw the same occupant).
 * The next step is the one command that accepts the hold: `slot release`
 * refuses a slot holding a workspace recovery, so that one names its resume.
 */
export async function describeSlotClaimBlocker(
  slotId: string,
  blocker: NonNullable<ReturnType<typeof slotClaimBlocker>>,
  listSlotRuns: () => Promise<SlotHistoryRun[]>,
): Promise<string> {
  if (blocker.kind !== 'occupied') return blocker.detail;
  const leftBy = (await listSlotRuns())
    .filter(
      (run) =>
        run.slotId === slotId &&
        run.slotTeardownSkipped === blocker.detail &&
        run.steps.some((step) => step.name === 'find-slot' && step.status === 'done'),
    )
    .sort((a, b) => (b.statusChangedAt ?? '').localeCompare(a.statusChangedAt ?? ''))[0];
  const since = leftBy
    ? ` since ${leftBy.statusChangedAt ?? 'an unknown time'}, left by run ${leftBy.id} (${leftBy.status})`
    : '';
  const next = blocker.pendingRecovery
    ? `resume its recovery with \`farmslot slot refresh ${slotId} --recover\``
    : `release it with \`farmslot slot release ${slotId}\``;
  return `slot remains occupied${since}: ${blocker.detail}; ${next}`;
}
