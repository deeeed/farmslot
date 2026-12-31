import {
  type ReviewAttempt,
  type ReviewMode,
  type ReviewValidationDepth,
  type WorkerSignal,
} from '@farmslot/protocol';

import { runSupersededSince } from '../../run-engine/run-generation.js';
import { getRun, updateRun } from '../../runs/store.js';
import { withNativeReviewMutation } from '../native-review-operation.js';
import { type ReviewAgentResult, runReviewAgent } from '../review-agent.js';
import { reviewNoVerdictCapReason } from '../review-round-budget.js';
import { reReviewOfStatus } from '../session-mode.js';
import { captureFixDeltaSnapshot, reviewAttemptFromResult } from '../snapshots.js';
import { UncommittedReviewFixError } from '../uncommitted-fix-error.js';

import {
  blockedReviewAttempt,
  completeReviewFix,
  fixDeltaIsKnownEmpty,
  partialBlockReason,
} from './fix-completion.js';
import { type RecoveredFixState } from './fix-recovery-state.js';
import { PRODUCTION_DEPS } from './retry-deps.js';
import { runReviewRetryLoop } from './retry-loop.js';
import { type ReviewResult, type SlotVars } from './types.js';

type FixDeltaCapture = Awaited<ReturnType<typeof captureFixDeltaSnapshot>>;

export interface ReReviewRecoveredFixOpts {
  vars: SlotVars;
  taskDir: string;
  slotId: string;
  runId: string;
  start: number;
  recoveryGeneration: number;
  reviewRunner: string;
  model: string;
  effort: string | null | undefined;
  workerRunner: string;
  maxRetries: number;
  reviewTimeoutMs: number;
  validationDepth: ReviewValidationDepth;
  artifactScope: string | null | undefined;
  mode: ReviewMode;
  recoveredRetryCount: number;
  fixSignal: WorkerSignal;
  state: RecoveredFixState;
  setProgressDetail: (runId: string, detail: string) => void;
}

function buildRecoveredCapOrBlockResult(opts: {
  state: RecoveredFixState;
  /** The attempts before this fix; the last one raised its findings. */
  priorAttempts: ReviewAttempt[];
  fixDelta: FixDeltaCapture;
  mode: ReviewMode;
  validationDepth: ReviewValidationDepth;
  recoveredRetryCount: number;
  maxRetries: number;
  start: number;
  workerBlockReason: string | null;
  capReason: string | undefined;
}): ReviewResult | null {
  const {
    state,
    priorAttempts,
    fixDelta,
    mode,
    validationDepth,
    recoveredRetryCount,
    maxRetries,
    start,
    workerBlockReason,
    capReason,
  } = opts;
  const { issues, recheckLoop, priorResult } = state;
  if (workerBlockReason && fixDeltaIsKnownEmpty(fixDelta.snapshot)) {
    return {
      verdict: 'blocked',
      reason: workerBlockReason,
      issues,
      validationDepth,
      retryCount: recoveredRetryCount,
      maxRetries,
      fixDelta: fixDelta.snapshot,
      attempts: [
        ...priorAttempts,
        {
          mode,
          loopNumber: recheckLoop,
          verdict: 'failed',
          unresolvedCount: issues.length,
          issues,
          validationDepth,
          fixDelta: fixDelta.snapshot,
          artifactPaths: fixDelta.artifactPaths,
        },
      ],
      feedbackSent: true,
      durationMs: Date.now() - start,
    };
  }
  if (!capReason) return null;
  // A worker that blocked mid-fix keeps its block; the cap only stops the re-review.
  if (workerBlockReason) {
    return {
      verdict: 'blocked',
      reason: `${workerBlockReason}; ${capReason}`,
      issues,
      validationDepth,
      usage: priorResult.usage,
      reviewSnapshot: priorResult.reviewSnapshot,
      fixDelta: fixDelta.snapshot,
      attempts: [
        ...priorAttempts,
        {
          mode,
          loopNumber: recheckLoop,
          verdict: 'failed',
          reason: workerBlockReason,
          unresolvedCount: issues.length,
          issues,
          validationDepth,
          fixDelta: fixDelta.snapshot,
          artifactPaths: fixDelta.artifactPaths,
        },
      ],
      retryCount: recoveredRetryCount,
      maxRetries,
      feedbackSent: true,
      recoveryContinuationPending: false,
      durationMs: Date.now() - start,
    };
  }
  return {
    ...priorResult,
    reason: capReason,
    fixDelta: fixDelta.snapshot,
    attempts: priorAttempts,
    timeline: priorAttempts.flatMap((attempt) => attempt.timeline ?? []),
    retryCount: recoveredRetryCount,
    maxRetries,
    // The fix reached the worker; an operator's Request Review re-reviews it.
    feedbackSent: true,
    recoveryContinuationPending: false,
    durationMs: Date.now() - start,
  };
}

function buildRecoveredPartialBlockResult(opts: {
  retryResult: ReviewAgentResult;
  priorResult: ReviewAgentResult;
  /** The attempts before this fix; the last one raised its findings. */
  priorAttempts: ReviewAttempt[];
  recheckLoop: number;
  fixDelta: FixDeltaCapture;
  workerBlockReason: string;
  validationDepth: ReviewValidationDepth;
  recoveredRetryCount: number;
  maxRetries: number;
  start: number;
}): ReviewResult {
  const {
    retryResult,
    priorResult,
    priorAttempts,
    recheckLoop,
    fixDelta,
    workerBlockReason,
    validationDepth,
    recoveredRetryCount,
    maxRetries,
    start,
  } = opts;
  const reviewed = retryResult.incomplete ? priorResult : retryResult;
  const pending =
    !retryResult.incomplete && retryResult.verdict === 'issues' && retryResult.issues.length > 0;
  const secondAttempt = blockedReviewAttempt(
    reviewAttemptFromResult(retryResult, recheckLoop, fixDelta.snapshot, fixDelta.artifactPaths),
    workerBlockReason,
  );
  return {
    verdict: 'blocked',
    reason: workerBlockReason,
    issues: reviewed.issues,
    validationDepth,
    usage: reviewed.usage,
    reviewSnapshot: reviewed.reviewSnapshot,
    fixDelta: fixDelta.snapshot,
    attempts: [...priorAttempts, secondAttempt],
    timeline: secondAttempt.timeline,
    retryCount: recoveredRetryCount,
    maxRetries,
    feedbackSent: !pending,
    recoveryContinuationPending: pending,
    durationMs: Date.now() - start,
  };
}

/** The owning review's recorded attempts keep their results and timestamps; the
 *  reconstructed issues attempt only fills in a reviewed verdict the history lacks.
 *  A legacy attempt can carry another loop number than its launch, so it also matches
 *  the reviewed context by launch time. */
function recordedAttemptsWithReviewed(
  recorded: readonly ReviewAttempt[] | undefined,
  initialAttempt: ReviewAttempt,
  reviewedLaunchTimes: readonly string[],
): ReviewAttempt[] {
  const owned = recorded ?? [];
  return owned.some(
    (attempt) =>
      attempt.loopNumber === initialAttempt.loopNumber ||
      (!!attempt.startedAt && reviewedLaunchTimes.includes(attempt.startedAt)),
  )
    ? [...owned]
    : [...owned, initialAttempt];
}

async function runRecoveredReReviewAgentPass(
  opts: ReReviewRecoveredFixOpts,
  priorAttempts: ReviewAttempt[],
  fixDelta: FixDeltaCapture,
  workerBlockReason: string | null,
): Promise<ReviewResult> {
  const {
    issues,
    fixBaseSha,
    ownerReview,
    lineage,
    recheckLoop,
    priorResult,
    reviewedLaunchTimes,
  } = opts.state;
  opts.setProgressDetail(
    opts.runId,
    `${workerBlockReason ? 'Worker made partial fixes before blocking' : 'Worker fix complete'}; running ${opts.reviewRunner} re-review (${recheckLoop})...`,
  );
  updateRun(opts.runId, { status: 'reviewing' });
  // ADR-063 Amendment 5: the recovered re-review continues the lineage that raised the
  // findings; the fix's delivery base is the head that lineage reviewed.
  const reviewedHeadSha = reReviewOfStatus(ownerReview)?.lastReviewedHeadSha ?? fixBaseSha;
  const rereview =
    lineage && reviewedHeadSha
      ? { lastReviewedHeadSha: reviewedHeadSha, priorIssues: issues }
      : undefined;
  let retryResult: ReviewAgentResult;
  try {
    retryResult = await runReviewAgent(
      opts.vars,
      opts.reviewRunner,
      opts.model,
      opts.taskDir,
      opts.slotId,
      opts.runId,
      opts.reviewTimeoutMs,
      recheckLoop,
      opts.validationDepth,
      opts.artifactScope,
      rereview ? 'warm' : opts.mode,
      opts.effort,
      lineage,
      rereview,
    );
  } catch (error) {
    if (!(error instanceof UncommittedReviewFixError)) throw error;
    return {
      ...priorResult,
      verdict: 'blocked',
      reason: workerBlockReason ?? error.message,
      fixDelta: fixDelta.snapshot,
      attempts: priorAttempts,
      retryCount: opts.recoveredRetryCount,
      maxRetries: opts.maxRetries,
      feedbackSent: true,
      recoveryContinuationPending: false,
      durationMs: Date.now() - opts.start,
    };
  }
  if (workerBlockReason) {
    return buildRecoveredPartialBlockResult({
      retryResult,
      priorResult,
      priorAttempts,
      recheckLoop,
      fixDelta,
      workerBlockReason: partialBlockReason(workerBlockReason, retryResult),
      validationDepth: opts.validationDepth,
      recoveredRetryCount: opts.recoveredRetryCount,
      maxRetries: opts.maxRetries,
      start: opts.start,
    });
  }
  const reviewResult = {
    ...retryResult,
    fixDelta: fixDelta.snapshot,
    artifactPaths: [...(retryResult.artifactPaths ?? []), ...fixDelta.artifactPaths],
  };
  return await runReviewRetryLoop({
    vars: opts.vars,
    taskDir: opts.taskDir,
    slotId: opts.slotId,
    runId: opts.runId,
    start: opts.start,
    workerRunner: opts.workerRunner,
    reviewRunner: opts.reviewRunner,
    model: opts.model,
    effort: opts.effort,
    maxRetries: opts.maxRetries,
    reviewTimeoutMs: opts.reviewTimeoutMs,
    reviewResult,
    // The re-review ran and was admitted at recheckLoop. Without these attempts the
    // loop would re-number it from the retry count, which no round admission names.
    priorAttempts: [
      ...(opts.state.recordedAttempts ??
        recordedAttemptsWithReviewed(
          ownerReview?.attempts,
          priorAttempts.at(-1)!,
          reviewedLaunchTimes,
        )),
      reviewAttemptFromResult(reviewResult, recheckLoop),
    ],
    retryCount: opts.recoveredRetryCount,
    validationDepth: opts.validationDepth,
    artifactScope: opts.artifactScope,
    mode: opts.mode,
    feedbackAlreadySent: true,
  });
}

export async function reReviewRecoveredFix(
  opts: ReReviewRecoveredFixOpts,
): Promise<ReviewResult | null> {
  const {
    issues,
    fixBaseSha,
    ownerReview,
    reviewedLoop,
    recheckLoop,
    reviewSnapshot,
    priorResult,
  } = opts.state;
  const workerBlockReason =
    opts.fixSignal.status === 'blocked'
      ? (opts.fixSignal.reason ?? 'worker blocked during review fix')
      : null;
  // Keep the reusable fix-context watch; the next review round uses the same files.
  const fixDelta = await withNativeReviewMutation(() =>
    captureFixDeltaSnapshot(opts.vars, opts.taskDir, recheckLoop, fixBaseSha, opts.artifactScope),
  );
  if (runSupersededSince(getRun(opts.runId), opts.recoveryGeneration)) return null;
  const reviewedAttempt: ReviewAttempt = {
    mode: priorResult.mode ?? opts.mode,
    session: priorResult.session,
    usage: priorResult.usage,
    loopNumber: reviewedLoop,
    verdict: 'issues',
    unresolvedCount: issues.length,
    issues,
    validationDepth: opts.validationDepth,
    ...(reviewSnapshot ? { reviewSnapshot } : {}),
  };
  const priorAttempts = opts.state.recordedAttempts ?? [reviewedAttempt];
  if (workerBlockReason && fixDeltaIsKnownEmpty(fixDelta.snapshot)) {
    return buildRecoveredCapOrBlockResult({
      state: opts.state,
      priorAttempts,
      fixDelta,
      mode: opts.mode,
      validationDepth: opts.validationDepth,
      recoveredRetryCount: opts.recoveredRetryCount,
      maxRetries: opts.maxRetries,
      start: opts.start,
      workerBlockReason,
      capReason: undefined,
    });
  }
  const completedFix = await completeReviewFix(
    opts.vars,
    opts.runId,
    opts.fixSignal,
    priorResult,
    ownerReview?.attempts?.length ? ownerReview.attempts : priorAttempts,
    fixDelta,
    opts.recoveredRetryCount,
    opts.maxRetries,
    opts.start,
    PRODUCTION_DEPS,
  );
  if (completedFix) return completedFix;
  // Restart recovery stops at the no-verdict cap like the retry loop (ADR-063 Amendment 2).
  const capRun = getRun(opts.runId);
  const capReason = capRun ? await reviewNoVerdictCapReason(capRun) : undefined;
  const capped = buildRecoveredCapOrBlockResult({
    state: opts.state,
    priorAttempts,
    fixDelta,
    mode: opts.mode,
    validationDepth: opts.validationDepth,
    recoveredRetryCount: opts.recoveredRetryCount,
    maxRetries: opts.maxRetries,
    start: opts.start,
    workerBlockReason,
    capReason,
  });
  if (capped) return capped;
  return runRecoveredReReviewAgentPass(opts, priorAttempts, fixDelta, workerBlockReason);
}
