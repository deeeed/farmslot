import {
  type ReviewAttempt,
  type ReviewLoopTimelineSegment,
  type ReviewMode,
  type ReviewValidationDepth,
  type WorkerSignal,
} from '@farmslot/protocol';

import { fixContextStatusForSignal } from '../../agents/contexts.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import { captureSessionAtEnd } from '../../run-traces/session-capture.js';
import { reReviewContinuation, type ReviewAgentResult } from '../review-agent.js';
import { incompleteReviewReason } from '../round-outcome.js';
import { debugReviewLog, durationBetween, reviewAttemptFromResult } from '../snapshots.js';
import { UncommittedReviewFixError } from '../uncommitted-fix-error.js';

import {
  blockedReviewAttempt,
  completeReviewFix,
  fixDeltaIsKnownEmpty,
  partialBlockReason,
} from './fix-completion.js';
import { type ReviewRetryDeps } from './retry-deps.js';
import { type ReviewResult, type SlotVars } from './types.js';

type FixDeltaCapture = Awaited<ReturnType<ReviewRetryDeps['captureFixDelta']>>;

export interface RunPostFixReReviewOpts {
  vars: SlotVars;
  taskDir: string;
  slotId: string;
  runId: string;
  start: number;
  reviewGeneration: number;
  workerRunner: string;
  reviewRunner: string;
  model: string;
  effort: string | null | undefined;
  reviewTimeoutMs: number;
  validationDepth: ReviewValidationDepth;
  artifactScope: string | null;
  mode: ReviewMode;
  result: ReviewAgentResult;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  feedbackSent: boolean;
  nextLoopNumber: number;
  fixBaseSha: string | null;
  fixStartedAt: string;
  fixCompletedAt: string;
  fixSignal: WorkerSignal;
  deps: ReviewRetryDeps;
}

function buildEmptyBlockRetryResult(
  opts: RunPostFixReReviewOpts,
  fixDelta: FixDeltaCapture,
  workerBlockReason: string,
): ReviewResult {
  const { result, attempts } = opts;
  attempts.push({
    mode: opts.mode,
    loopNumber: opts.nextLoopNumber,
    verdict: 'failed',
    unresolvedCount: result.issues.length,
    issues: result.issues,
    validationDepth: opts.validationDepth,
    fixDelta: fixDelta.snapshot,
    artifactPaths: fixDelta.artifactPaths,
    completedAt: opts.fixCompletedAt,
  });
  return {
    verdict: 'blocked',
    reason: workerBlockReason,
    issues: result.issues,
    validationDepth: opts.validationDepth,
    usage: result.usage,
    mode: result.mode,
    reviewId: result.reviewId,
    session: result.session,
    reviewerSessionId: result.reviewerSessionId,
    reviewSnapshot: result.reviewSnapshot,
    fixDelta: fixDelta.snapshot,
    attempts,
    retryCount: opts.retryCount,
    maxRetries: opts.maxRetries,
    feedbackSent: opts.feedbackSent,
    durationMs: Date.now() - opts.start,
  };
}

function buildPartialBlockRetryResult(
  opts: RunPostFixReReviewOpts,
  nextResult: ReviewAgentResult,
  fixDelta: FixDeltaCapture,
  workerBlockReason: string,
): ReviewResult {
  const reviewed = nextResult.incomplete ? opts.result : nextResult;
  const pending =
    !nextResult.incomplete && nextResult.verdict === 'issues' && nextResult.issues.length > 0;
  return {
    verdict: 'blocked',
    reason: workerBlockReason,
    issues: reviewed.issues,
    validationDepth: opts.validationDepth,
    usage: reviewed.usage,
    reviewId: reviewed.reviewId,
    mode: reviewed.mode,
    session: reviewed.session,
    reviewerSessionId: reviewed.reviewerSessionId,
    reviewSnapshot: reviewed.reviewSnapshot,
    fixDelta: fixDelta.snapshot,
    attempts: opts.attempts,
    timeline: opts.attempts.flatMap((attempt) => attempt.timeline ?? []),
    retryCount: opts.retryCount,
    maxRetries: opts.maxRetries,
    feedbackSent: !pending,
    recoveryContinuationPending: pending,
    durationMs: Date.now() - opts.start,
  };
}

async function executePostFixReviewAgent(
  opts: RunPostFixReReviewOpts,
  fixDelta: FixDeltaCapture,
  fixSegment: ReviewLoopTimelineSegment,
  workerBlockReason: string | null,
): Promise<{ nextResult?: ReviewAgentResult; earlyResult?: ReviewResult }> {
  const { result, attempts, deps } = opts;
  debugReviewLog(`[review] run ${opts.runId.slice(0, 8)} — re-reviewing after worker fix`);
  if (deps.setRunStatus) {
    if (runSupersededSince(deps.getRun(opts.runId), opts.reviewGeneration))
      throw new Error('Review fix was superseded before re-review');
    deps.setRunStatus(opts.runId, 'reviewing');
  }
  deps.setProgressDetail?.(
    opts.runId,
    `${workerBlockReason ? 'Worker made partial fixes before blocking' : 'Worker fix complete'}; running ${opts.reviewRunner} re-review (${opts.nextLoopNumber})...`,
  );
  // ADR-063 Amendment 5: the re-review continues the lineage that raised the findings.
  const rereview = reReviewContinuation(result);
  let nextResult: ReviewAgentResult;
  try {
    nextResult = await deps.runReviewAgent(
      opts.vars,
      opts.reviewRunner,
      opts.model,
      opts.taskDir,
      opts.slotId,
      opts.runId,
      opts.reviewTimeoutMs,
      opts.nextLoopNumber,
      opts.validationDepth,
      opts.artifactScope,
      rereview ? 'warm' : opts.mode,
      opts.effort,
      result.reviewId,
      rereview,
    );
  } catch (error) {
    if (!(error instanceof UncommittedReviewFixError)) throw error;
    return {
      earlyResult: {
        ...result,
        verdict: 'blocked',
        reason: workerBlockReason ?? error.message,
        fixDelta: fixDelta.snapshot,
        attempts,
        retryCount: opts.retryCount,
        maxRetries: opts.maxRetries,
        feedbackSent: true,
        recoveryContinuationPending: false,
        durationMs: Date.now() - opts.start,
      },
    };
  }
  const retryAttempt: ReviewAttempt = {
    ...reviewAttemptFromResult(
      nextResult,
      opts.nextLoopNumber,
      fixDelta.snapshot,
      fixDelta.artifactPaths,
    ),
    timeline: [fixSegment, ...(nextResult.timeline ?? [])],
  };
  const blockReason = workerBlockReason && partialBlockReason(workerBlockReason, nextResult);
  attempts.push(blockReason ? blockedReviewAttempt(retryAttempt, blockReason) : retryAttempt);
  debugReviewLog(`[review] run ${opts.runId.slice(0, 8)} — retry verdict: ${nextResult.verdict}`);
  if (blockReason) {
    return {
      earlyResult: buildPartialBlockRetryResult(opts, nextResult, fixDelta, blockReason),
    };
  }
  return { nextResult };
}

export async function runPostFixReReview(
  opts: RunPostFixReReviewOpts,
): Promise<{ nextResult?: ReviewAgentResult; earlyResult?: ReviewResult }> {
  const { fixSignal, result, attempts, deps } = opts;
  const workerBlockReason =
    fixSignal.status === 'blocked'
      ? (fixSignal.reason ?? 'worker blocked during review fix')
      : null;
  if (workerBlockReason) {
    debugReviewLog(
      `[review] run ${opts.runId.slice(0, 8)} — worker blocked during review fix: ${workerBlockReason}`,
    );
  }
  await deps.markAgentContextStatus(
    opts.runId,
    'review-fix',
    fixContextStatusForSignal(fixSignal.status),
    { lastSignalAt: new Date().toISOString() },
  );
  await deps.unwatchContext(opts.slotId, 'review-fix');
  // ADR-039 Amendment 10: the fix session answers the round before nextLoopNumber.
  captureSessionAtEnd({
    runId: opts.runId,
    contextId: 'review-fix',
    vars: opts.vars,
    answersRound: opts.nextLoopNumber - 1,
  });
  const fixDelta = await deps.captureFixDelta(
    opts.vars,
    opts.taskDir,
    opts.nextLoopNumber,
    opts.fixBaseSha,
    opts.artifactScope,
  );
  if (workerBlockReason && fixDeltaIsKnownEmpty(fixDelta.snapshot)) {
    return { earlyResult: buildEmptyBlockRetryResult(opts, fixDelta, workerBlockReason) };
  }
  const fixSegment: ReviewLoopTimelineSegment = {
    kind: 'worker-fix',
    loopNumber: opts.nextLoopNumber,
    runner: opts.workerRunner,
    model: opts.model,
    startedAt: opts.fixStartedAt,
    completedAt: opts.fixCompletedAt,
    durationMs: durationBetween(opts.fixStartedAt, opts.fixCompletedAt),
    verdict: Boolean(workerBlockReason) || fixSignal.status === 'failed' ? 'failed' : 'pass',
    unresolvedCount: workerBlockReason ? result.issues.length : 0,
    artifactPaths: fixDelta.artifactPaths,
  };
  const completedFix = await completeReviewFix(
    opts.vars,
    opts.runId,
    fixSignal,
    result,
    attempts,
    fixDelta,
    opts.retryCount,
    opts.maxRetries,
    opts.start,
    deps,
  );
  if (completedFix) return { earlyResult: completedFix };
  return executePostFixReviewAgent(opts, fixDelta, fixSegment, workerBlockReason);
}

export function buildRetryLoopTerminalResult(opts: {
  runId: string;
  result: ReviewAgentResult;
  attempts: ReviewAttempt[];
  validationDepth: ReviewValidationDepth;
  retryCount: number;
  maxRetries: number;
  feedbackSent: boolean;
  roundLimitReason: string | undefined;
  capReason: string | undefined;
  start: number;
}): ReviewResult {
  const {
    runId,
    result,
    attempts,
    validationDepth,
    retryCount,
    maxRetries,
    feedbackSent,
    roundLimitReason,
    capReason,
    start,
  } = opts;
  if (result.incomplete) {
    // A re-review after a fix pass ended without a usable result. Its verdict
    // is a placeholder 'pass' from readReviewFeedback — returning it would
    // silently clear the previous reviewer's unresolved issues. Surface as
    // skipped (like the initial-review incomplete path) so the gate re-presents.
    console.warn(
      `[review] run ${runId.slice(0, 8)} — INCOMPLETE re-review: ${incompleteReviewReason(result)}`,
    );
    return {
      skipped: true,
      reason: incompleteReviewReason(result),
      retryCount,
      maxRetries,
      feedbackSent,
      validationDepth,
      usage: result.usage,
      mode: result.mode,
      reviewId: result.reviewId,
      session: result.session,
      reviewerSessionId: result.reviewerSessionId,
      reviewSnapshot: result.reviewSnapshot,
      attempts,
      timeline: attempts.flatMap((attempt) => attempt.timeline ?? []),
      durationMs: Date.now() - start,
    };
  }

  // Reaching this return with unresolved issues means the latest review
  // generation has not been handed to the worker. `feedbackSent` may still be
  // true from an earlier generation, but persisting that historical value
  // makes recovery believe there is nothing left to deliver.
  const latestFindingsPendingDelivery = result.verdict === 'issues' && result.issues.length > 0;
  const retriesExhausted =
    Boolean(roundLimitReason) || (maxRetries > 0 && retryCount >= maxRetries);
  return {
    verdict: result.verdict,
    issues: result.issues,
    validationDepth,
    usage: result.usage,
    reviewId: result.reviewId,
    mode: result.mode,
    session: result.session,
    reviewerSessionId: result.reviewerSessionId,
    reviewSnapshot: result.reviewSnapshot,
    fixDelta: attempts.at(-1)?.fixDelta,
    attempts,
    timeline: attempts.flatMap((attempt) => attempt.timeline ?? []),
    retryCount,
    maxRetries,
    feedbackSent: latestFindingsPendingDelivery ? false : feedbackSent,
    recoveryContinuationPending: latestFindingsPendingDelivery && !retriesExhausted,
    ...(roundLimitReason ? { reason: roundLimitReason, maxRetriesExhausted: true } : {}),
    // A cap stop leaves its findings continuable: Continue Fixing is an operator pass.
    ...(capReason ? { reason: capReason } : {}),
    durationMs: Date.now() - start,
  };
}
