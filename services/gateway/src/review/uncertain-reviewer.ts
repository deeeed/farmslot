// A reviewer whose start the gateway could not confirm: it may be running, or already finished.
import { type AgentContext, PipelineSteps, type Run } from '@farmslot/protocol';

/** Its lease is still this run's. A review attempt that lost contact records `failed` and keeps it. */
function holdsOpenLease(context: AgentContext): boolean {
  const binding = context.nativeSession;
  return (
    Boolean(binding && !binding.closedAt && !binding.releasedAt && !binding.stopUnconfirmedAt) &&
    !context.reviewResultValidatedAt &&
    context.status !== 'complete' &&
    context.status !== 'blocked'
  );
}

/** The newest native reviewer of this run that nothing settled. */
export function unsettledNativeReviewer(
  run: Pick<Run, 'agentContexts'>,
): (AgentContext & { runner: string }) | undefined {
  const newest = run.agentContexts?.filter((context) => context.role === 'review').at(-1);
  return newest?.runner && holdsOpenLease(newest)
    ? { ...newest, runner: newest.runner }
    : undefined;
}

/**
 * The reviewer a replay of REVIEW must reattach to instead of starting another. An uncertain stop
 * is not a start: `reconcileReviewStopsBeforeReplay` settles that one.
 */
export function uncertainReviewerToAdopt(
  run: Pick<Run, 'agentContexts' | 'steps'>,
): (AgentContext & { runner: string }) | undefined {
  const operation = run.steps.find((step) => step.name === PipelineSteps.REVIEW)?.outputs
    ?.nativeWorkerOperationUncertain;
  return typeof operation === 'string' && operation !== 'stop'
    ? unsettledNativeReviewer(run)
    : undefined;
}

/**
 * Whether this generation's REVIEW replay took over this reviewer. Its id carries the generation
 * that launched it, so the replay names it on the step.
 */
export function isAdoptedReviewer(run: Pick<Run, 'steps'>, context: AgentContext): boolean {
  return (
    run.steps.find((step) => step.name === PipelineSteps.REVIEW)?.inputs?.adoptReviewerContextId ===
      context.id && holdsOpenLease(context)
  );
}
