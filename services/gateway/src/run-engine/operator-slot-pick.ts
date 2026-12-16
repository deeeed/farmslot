// operator-slot-pick.ts: the slot an operator chose for a run's find-slot step, read from
// its resolved decisions.
import type { Run } from '@farmslot/protocol';

import { findLatestResolvedDecision } from './decision-replay.js';

/**
 * The operator's pick a Continue was given for, when that answer is the latest. It is
 * read from the stored card, so a Continue resolved with no attempt waiting (after a
 * gateway restart) still pins the pick.
 */
export function continuedOperatorPick(run: Run): string | undefined {
  const decision = findLatestResolvedDecision(run.decisions, 'app_binding_mismatch');
  const payload = decision?.payload;
  return decision?.resolvedAction === 'continue' &&
    payload?.kind === 'app_binding_mismatch' &&
    payload.operatorPick
    ? payload.slotId
    : undefined;
}

/** The slot an operator picked in this find-slot attempt's latest resolved slot decision, if any. */
export function operatorPickedSlot(run: Run): string | undefined {
  const since = run.steps.find((step) => step.name === 'find-slot')?.startedAt ?? '';
  const picked = [...run.decisions]
    .reverse()
    .find(
      (decision) =>
        (decision.type === 'engine_no_suitable_slot' ||
          decision.type === 'engine_branch_affinity_nudge') &&
        decision.resolvedAt &&
        decision.createdAt >= since,
    )?.selectionData?.slotId;
  return typeof picked === 'string' && picked ? picked : undefined;
}
