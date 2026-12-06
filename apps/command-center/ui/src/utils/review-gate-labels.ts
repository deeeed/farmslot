import {
  latestExhaustedReview,
  reviewSourceLabel,
  type ReviewStatus,
  type Run,
  type RunListRow,
} from '@farmslot/protocol';

export function reviewSegmentLabel(review: Pick<ReviewStatus, 'source'>, order: number): string {
  return `${reviewSourceLabel(review)} ${order}`;
}

const ACTIVE_REVIEW_CONTEXT_STATUSES = new Set(['launching', 'working', 'waiting']);

export function activePublicationReviewLabel(
  run: Pick<Run, 'agentContexts'> | undefined,
): string | null {
  const contexts = run?.agentContexts ?? [];
  if (
    contexts.some(
      (context) =>
        context.role === 'review-fix' && ACTIVE_REVIEW_CONTEXT_STATUSES.has(context.status),
    )
  ) {
    return 'Review fix';
  }
  if (
    contexts.some(
      (context) => context.role === 'review' && ACTIVE_REVIEW_CONTEXT_STATUSES.has(context.status),
    )
  ) {
    return 'Review';
  }
  return null;
}

export function compactHumanGateLabel(
  run: Pick<RunListRow, 'agentContexts' | 'decisions' | 'engineState'> | undefined,
): string {
  const activeReview = activePublicationReviewLabel(run);
  if (activeReview) return activeReview.toLowerCase();
  if (run?.engineState?.publishGate?.reviewLaunchRejection) {
    return 'review launch paused';
  }
  if ((run?.engineState?.publishGate?.reviewSequence?.length ?? 0) > 0) {
    return 'review';
  }

  const decision = [...(run?.decisions ?? [])]
    .reverse()
    .find((candidate) => candidate.type === 'engine_human_gate' && !candidate.resolvedAt);
  if (decision?.actions?.some((action) => action.id === 'approve-publish')) {
    return 'publish ready';
  }

  const reviews = run?.engineState?.publishGate?.reviews ?? [];
  if (latestExhaustedReview(reviews)) return 'review retries exhausted';
  if (reviews.some((review) => review.verdict === 'issues' || review.unresolvedCount > 0)) {
    return 'review blocked';
  }
  return 'operator gate';
}
