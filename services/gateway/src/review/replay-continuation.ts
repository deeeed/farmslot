// A replayed re-review whose prior session is gone still reviews that round's delta.
import {
  type AgentContext,
  PipelineSteps,
  type ReviewIssue,
  type ReviewSelection,
  type Run,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';

import { replayedReviewContext } from './orchestrator/policy.js';
import type { ReviewOptions } from './orchestrator/types.js';
import { readReviewFeedback } from './feedback.js';
import type { ReReviewContinuation } from './review-agent.js';
import { lastValidatedReview, latestReviewOfLineage } from './session-mode.js';

type Reviews = Pick<Run, 'agentContexts' | 'engineState'>;

export interface ReviewedBaseline {
  contextId: string;
  reviewId: string;
  runner: string;
  model: string | null;
  effort: string | null;
  headSha: string;
}

/** The recorded result of the round this context reviewed. */
function recordedResult(run: Reviews, context: AgentContext) {
  const reviews = run.engineState?.publishGate?.reviews ?? [];
  const result = lastValidatedReview(latestReviewOfLineage(reviews, context.reviewId ?? ''));
  return result?.sessionId && result.sessionId === context.runnerSessionId ? result : undefined;
}

/** A publication review has its own artifacts and its own re-review, so it is no baseline here. */
function baselineOf(run: Reviews, context: AgentContext): ReviewedBaseline | undefined {
  const headSha =
    recordedResult(run, context)?.headSha ??
    (context.reviewResultValidatedAt ? context.deliveryBaselineRef?.trim() : undefined);
  return context.role === 'review' &&
    !context.artifactScope &&
    context.reviewId &&
    context.runner &&
    headSha &&
    /^[0-9a-f]{40}$/i.test(headSha)
    ? {
        contextId: context.id,
        reviewId: context.reviewId,
        runner: context.runner,
        model: context.model ?? null,
        effort: context.effort ?? null,
        headSha,
      }
    : undefined;
}

/** The last round, with the head it reviewed, of the lineage a replay continues. */
export function lastReviewedBaseline(
  run: Reviews,
  selection?: ReviewSelection,
): ReviewedBaseline | undefined {
  const requested = replayedReviewContext(run, selection);
  if (!requested?.reviewId || requested.artifactScope) return undefined;
  return (run.agentContexts ?? [])
    .filter((context) => context.reviewId === requested.reviewId)
    .map((context) => baselineOf(run, context))
    .filter((baseline) => baseline !== undefined)
    .at(-1);
}

/** That round's findings, or undefined when no record of them is left. */
async function findingsOf(
  run: Run,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  context: AgentContext,
): Promise<ReviewIssue[] | undefined> {
  const recorded = recordedResult(run, context);
  if (recorded) return recorded.issues;
  const feedback = await readReviewFeedback(vars, taskDir, undefined, context.reviewResultFile);
  return feedback.incomplete ? run.engineState?.openReviewFindings : feedback.issues;
}

/**
 * The re-review a REVIEW replay recorded on its step: the lineage's reviewed head and findings.
 * A publication review or a continued result carries its own.
 */
export async function replayedRereview(
  run: Run,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  options: Pick<ReviewOptions, 'mode' | 'publicationReview' | 'resumeFromResult'>,
): Promise<{ reviewId: string; rereview: ReReviewContinuation } | undefined> {
  if (options.mode !== 'warm' || options.publicationReview || options.resumeFromResult)
    return undefined;
  const inputs = run.steps.find((step) => step.name === PipelineSteps.REVIEW)?.inputs;
  const context = run.agentContexts?.find(
    (candidate) => candidate.id === inputs?.rereviewOfContextId,
  );
  const baseline = context && baselineOf(run, context);
  if (!baseline) return undefined;
  const priorIssues = await findingsOf(run, vars, taskDir, context);
  if (!priorIssues) {
    // A session that is still there remembers its findings; a fresh one must be given them.
    if (!inputs?.freshSessionReason) return undefined;
    throw new Error(
      `The findings of review ${baseline.reviewId} are gone, and so is its session: a re-review would miss them. Replay review with a runner or model named to start a COLD review`,
    );
  }
  return {
    reviewId: baseline.reviewId,
    rereview: { lastReviewedHeadSha: baseline.headSha, priorIssues },
  };
}
