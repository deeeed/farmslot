import type {
  AcceptanceCriterionStatus,
  AcceptanceCriterionView,
  RecipeEvidenceClass,
} from '@farmslot/protocol';

import type { AcceptanceClaimTone } from './publication-gate.js';

/** Only behavior seen on the UI reads as proven in the app. */
const PROVEN_LABELS: Record<RecipeEvidenceClass, string> = {
  observed_behavior: 'Proven in app',
  controlled_probe: 'Proven by probe',
  tests_only: 'Proven by tests only',
  unverified: 'Unverified',
};
/** Proof recorded without a class: older ledgers, or criteria only review children settle. */
const UNCLASSED_PROOF = 'Proven';
const PROVEN_STATES: ReadonlySet<string> = new Set([
  UNCLASSED_PROOF,
  'Verified in code',
  PROVEN_LABELS.observed_behavior,
  PROVEN_LABELS.controlled_probe,
  PROVEN_LABELS.tests_only,
]);

export function provenClaimLabel(
  status: Pick<AcceptanceCriterionStatus, 'proofMode' | 'evidenceClass'>,
): string {
  if (status.proofMode === 'review') return 'Verified in code';
  return status.evidenceClass ? PROVEN_LABELS[status.evidenceClass] : UNCLASSED_PROOF;
}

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
  if (status?.verdict === 'proven') return provenClaimLabel(status);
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
