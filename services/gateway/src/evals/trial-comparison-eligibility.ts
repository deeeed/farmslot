import type { EvalBlindTrial, EvalComparisonEligibility, Run } from '@farmslot/protocol';

import { blindTrialEligibility } from './blind-inputs.js';

/** A trial the monitor had to nudge is not comparable with one that finished unassisted. */
export function trialComparisonEligibility(
  run: Run,
  blind: EvalBlindTrial | undefined,
): EvalComparisonEligibility {
  const eligibility = blindTrialEligibility(blind);
  const { nudgeCount } = run.metrics;
  return eligibility.status === 'eligible' && nudgeCount > 0
    ? {
        ...eligibility,
        status: 'invalid',
        reason: `The monitor nudged the worker before its first output (nudge count ${nudgeCount}).`,
      }
    : eligibility;
}
