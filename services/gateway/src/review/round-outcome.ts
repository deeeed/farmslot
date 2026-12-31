// How one finished reviewer attempt settles its round: a verdict spends it, anything else says why not.
import type { AgentContext } from '@farmslot/protocol';

import type { ReviewAgentResult } from './review-agent.js';
import { recordReviewRoundVerdict, settleReviewRoundNoVerdict } from './review-round-budget.js';

/** Why a review without a verdict ended, as its round, run and eval trial report it. */
export const incompleteReviewReason = (
  review: Pick<ReviewAgentResult, 'incompleteReason'>,
): string => review.incompleteReason ?? 'no-feedback-file';

export async function settleReviewRoundOutcome(
  runId: string,
  roundId: string,
  review: ReviewAgentResult,
  context: AgentContext,
): Promise<void> {
  if (review.incomplete)
    await settleReviewRoundNoVerdict(runId, roundId, incompleteReviewReason(review));
  else await recordReviewRoundVerdict(runId, roundId, context);
}
