// A replayed re-review whose prior session is gone still reviews that round's delta.
import {
  type AgentContext,
  PipelineSteps,
  type ReviewSelection,
  type Run,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';

import type { ReviewOptions } from './orchestrator/types.js';
import { readReviewFeedback } from './feedback.js';
import type { ReReviewContinuation } from './review-agent.js';

export interface ReviewedBaseline {
  contextId: string;
  reviewId: string;
  runner: string;
  model: string | null;
  effort: string | null;
  headSha: string;
}

function baselineOf(context: AgentContext): ReviewedBaseline | undefined {
  const headSha = context.deliveryBaselineRef?.trim();
  return context.role === 'review' &&
    context.reviewResultValidatedAt &&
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

/** The run's last validated round by the selected reviewer that recorded the head it reviewed. */
export function lastReviewedBaseline(
  run: Pick<Run, 'agentContexts'>,
  selection?: ReviewSelection,
): ReviewedBaseline | undefined {
  return (run.agentContexts ?? [])
    .map(baselineOf)
    .filter(
      (baseline) =>
        baseline &&
        (!selection ||
          (baseline.runner === selection.runner &&
            (!selection.model || baseline.model === selection.model))),
    )
    .at(-1);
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
  const contextId = run.steps.find((step) => step.name === PipelineSteps.REVIEW)?.inputs
    ?.rereviewOfContextId;
  const context = run.agentContexts?.find((candidate) => candidate.id === contextId);
  const baseline = context && baselineOf(context);
  if (!baseline) return undefined;
  const feedback = await readReviewFeedback(vars, taskDir, undefined, context.reviewResultFile);
  return {
    reviewId: baseline.reviewId,
    rereview: { lastReviewedHeadSha: baseline.headSha, priorIssues: feedback.issues },
  };
}
