// A reviewer whose start the gateway could not confirm: it may be running, or already finished.
import { type AgentContext, PipelineSteps, type Run } from '@farmslot/protocol';

import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

import { findUncertainReviewerOperation } from './terminal-result.js';

/** Its lease is still this run's. A review attempt that lost contact records `failed` and keeps it. */
export function holdsOpenLease(context: AgentContext): boolean {
  const binding = context.nativeSession;
  return (
    Boolean(binding && !binding.closedAt && !binding.releasedAt && !binding.stopUnconfirmedAt) &&
    !context.reviewResultValidatedAt &&
    context.status !== 'complete' &&
    context.status !== 'blocked'
  );
}

/** Name the reviewer an uncertain operation was for, so that a replay reattaches to that one. */
export function nameUncertainReviewer(error: unknown, context: AgentContext | undefined): unknown {
  const operation = findUncertainReviewerOperation(error);
  if (context && operation instanceof NativeWorkerOperationUncertainError) {
    operation.contextId ??= context.id;
    operation.leaseId ??= context.nativeSession?.leaseId;
  }
  return error;
}

interface UncertainStart {
  /** Absent on a record from before reviewers were named. */
  contextId?: unknown;
  leaseId?: unknown;
}

/**
 * The reviewer start REVIEW never saw confirmed: one it recorded, or one an earlier replay took
 * over and did not finish. An uncertain stop is not a start: `reconcileReviewStopsBeforeReplay`
 * settles that one.
 */
export function uncertainReviewStart(run: Pick<Run, 'steps'>): UncertainStart | undefined {
  const step = run.steps.find((candidate) => candidate.name === PipelineSteps.REVIEW);
  const operation = step?.outputs?.nativeWorkerOperationUncertain;
  if (typeof operation === 'string')
    return operation === 'stop'
      ? undefined
      : {
          contextId: step?.outputs?.nativeWorkerOperationUncertainContextId,
          leaseId: step?.outputs?.nativeWorkerOperationUncertainLeaseId,
        };
  return step?.inputs?.adoptReviewerContextId
    ? { contextId: step.inputs.adoptReviewerContextId, leaseId: step.inputs.adoptReviewerLeaseId }
    : undefined;
}

const isReviewer = (context: AgentContext, { contextId, leaseId }: UncertainStart) =>
  context.id === contextId && (!leaseId || context.nativeSession?.leaseId === leaseId);

/**
 * The reviewer a replay of REVIEW must reattach to instead of starting another. An unnamed one is
 * taken only when no other reviewer could be meant.
 */
export function uncertainReviewerToAdopt(
  run: Pick<Run, 'agentContexts' | 'steps'>,
): (AgentContext & { runner: string }) | undefined {
  const start = uncertainReviewStart(run);
  if (!start) return undefined;
  const open = (run.agentContexts ?? []).filter(
    (context) => context.role === 'review' && holdsOpenLease(context),
  );
  const reviewer = start.contextId
    ? open.find((context) => isReviewer(context, start))
    : open.length === 1
      ? open[0]
      : undefined;
  return reviewer?.runner ? { ...reviewer, runner: reviewer.runner } : undefined;
}

/**
 * Whether this generation's REVIEW replay took over this reviewer. Its id carries the generation
 * that launched it, so the replay names it on the step.
 */
export function isAdoptedReviewer(run: Pick<Run, 'steps'>, context: AgentContext): boolean {
  const inputs = run.steps.find((step) => step.name === PipelineSteps.REVIEW)?.inputs;
  return (
    isReviewer(context, {
      contextId: inputs?.adoptReviewerContextId,
      leaseId: inputs?.adoptReviewerLeaseId,
    }) && holdsOpenLease(context)
  );
}
