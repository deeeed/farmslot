import type { AcceptanceCriterionView, RecipeEvidenceClass } from '@farmslot/protocol';

import type { AcceptanceClaimTone } from './publication-gate.js';

/** Only behavior seen on the UI reads as proven in the app; older ledgers state no class. */
const PROVEN_LABELS: Record<RecipeEvidenceClass, string> = {
  observed_behavior: 'Proven in app',
  controlled_probe: 'Proven by probe',
  tests_only: 'Proven by tests only',
  unverified: 'Unverified',
};
const PROVEN_STATES: ReadonlySet<string> = new Set([
  'Verified in code',
  PROVEN_LABELS.observed_behavior,
  PROVEN_LABELS.controlled_probe,
  PROVEN_LABELS.tests_only,
]);

/** A label that states completed proof, whatever kind of evidence it rests on. */
export function isProvenClaimState(state: string): boolean {
  return PROVEN_STATES.has(state);
}

/** Classify an acceptance criterion row's operator-facing label. */
export function classifyAcceptanceClaimState(
  claim: Pick<AcceptanceCriterionView, 'id' | 'status'>,
  pending: ReadonlySet<string>,
  unassessedAsNotRun: boolean,
): string {
  const status = claim.status;
  if (status?.verdict === 'untestable') return 'Skipped';
  if (status?.verdict === 'proven') {
    return status.proofMode === 'review'
      ? 'Verified in code'
      : PROVEN_LABELS[status.evidenceClass ?? 'observed_behavior'];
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
  if (isProvenClaimState(state)) return 'proven';
  if (state === 'Skipped' || state === 'Not run') return 'untestable';
  if (state === 'Needs your look') return 'pending';
  return 'issue';
}
