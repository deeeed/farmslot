import type { AcceptanceCriterionView } from '@farmslot/protocol';

import type { AcceptanceClaimTone } from './publication-gate.js';

/** Classify an acceptance criterion row's operator-facing label. */
export function classifyAcceptanceClaimState(
  claim: Pick<AcceptanceCriterionView, 'id' | 'status'>,
  pending: ReadonlySet<string>,
  unassessedAsNotRun: boolean,
): string {
  const status = claim.status;
  if (status?.verdict === 'untestable') return 'Skipped';
  if (status?.verdict === 'proven') {
    return status.proofMode === 'review' ? 'Verified in code' : 'Proven in app';
  }
  if (
    pending.has(claim.id) ||
    (status?.verdict === 'awaiting-review' && status.proofMode !== 'review')
  ) {
    return 'Needs your look';
  }
  if (!status && unassessedAsNotRun) return 'Not run';
  return 'Not proven';
}

/** Map a classified operator-facing state label to its visual badge tone. */
export function classifyAcceptanceClaimTone(state: string): AcceptanceClaimTone {
  if (state === 'Proven in app' || state === 'Verified in code') return 'proven';
  if (state === 'Skipped' || state === 'Not run') return 'untestable';
  if (state === 'Needs your look') return 'pending';
  return 'issue';
}
