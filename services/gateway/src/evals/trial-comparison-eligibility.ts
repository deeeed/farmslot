import {
  type EvalBlindTrial,
  type EvalComparisonEligibility,
  isSkillOnlyRun,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

import { blindTrialEligibility } from './blind-inputs.js';

/** What a trial says from its start until its worker's first output is captured. */
export const FIRST_OUTPUT_PENDING: EvalComparisonEligibility = {
  status: 'pending',
  reason: 'First output has not been captured.',
};

/** The card raised when nudges run out. Continuing from it resets the run's nudge count to 0. */
export function isMaxNudgesDecision(decision: Pick<RunDecision, 'type'>): boolean {
  return decision.type === 'monitor_max_nudges';
}

/** A trial the monitor had to nudge is not comparable with one that finished unassisted. */
export function trialComparisonEligibility(
  run: Run,
  blind: EvalBlindTrial | undefined,
): EvalComparisonEligibility {
  if (isSkillOnlyRun(run))
    return { status: 'invalid', reason: 'Skill-only run: produced outside a blind trial.' };
  const eligibility = blindTrialEligibility(blind);
  const nudged = run.metrics.nudgeCount > 0 || run.decisions.some(isMaxNudgesDecision);
  return eligibility.status === 'eligible' && nudged
    ? {
        ...eligibility,
        status: 'invalid',
        reason: 'The monitor nudged the worker before its first output.',
      }
    : eligibility;
}
