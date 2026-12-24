import { type ReviewAttempt, type Run } from '@farmslot/protocol';

import { upsertAgentContext } from '../../agents/contexts.js';
import { onSlotReset } from '../../core/state.js';
import {
  endedFixSignal,
  evalFixContext,
  FIX_TURN_LOST,
  keepWorkerBlock,
  runEvalFixTurn,
} from '../../evals/fix-turn.js';
import { readEvalJudgeReceipt, recordEvalJudgeResult } from '../../evals/judge.js';
import { getRun, persistRunNow } from '../../runs/store.js';
import { withNativeReviewMutation, withNativeReviewOperation } from '../native-review-operation.js';
import { initReviewProgress } from '../progress.js';
import {
  liveNativeReviewer,
  reReviewContinuation,
  type ReviewAgentResult,
  runReviewAgent,
} from '../review-agent.js';
import { recordReviewedInputs } from '../reviewed-inputs.js';
import {
  invalidateWarmReviewerSessions,
  invalidateWarmReviewerSessionsForSlot,
  shouldRetainCompletedReviewer,
} from '../session-mode.js';
import { debugReviewLog, reviewAttemptFromResult } from '../snapshots.js';
import {
  isRecoverableReviewInfrastructureError,
  isRecoverableReviewStartupError,
  isReviewerCapacityError,
} from '../terminal-result.js';
import { UncommittedReviewFixError } from '../uncommitted-fix-error.js';

import {
  prepareReviewExecutionPlan,
  resumeReviewFromRecordedResult,
  type ReviewExecutionPlan,
} from './execute-plan.js';
import { recoverReviewFixPass } from './fix-recovery.js';
import { runReviewRetryLoop } from './retry-loop.js';
import {
  type BroadcastFn,
  effortRecordedByReview,
  type ReviewOptions,
  type ReviewResult,
} from './types.js';

export function initReview(broadcast: BroadcastFn): void {
  initReviewProgress(broadcast);
  // Recycle cancels active claims. Completed reviewer transcripts are retained
  // for a verified continuation of this repository/PR lineage.
  onSlotReset((slotId) => {
    invalidateWarmReviewerSessionsForSlot(slotId);
  });
}

export async function executeReview(
  runId: string,
  slotId: string,
  options: ReviewOptions = {},
): Promise<ReviewResult> {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  const result = await withNativeReviewOperation(run, async () => {
    const { reconcileUnconfirmedReviewStops } = await import('../reconcile-unconfirmed-stops.js');
    await reconcileUnconfirmedReviewStops(runId);
    const withFixTurn = (first: ReviewResult) =>
      runEvalFixTurn(runId, first, () =>
        executeOwnedReview(runId, slotId, { ...options, resumeFromResult: first }),
      );
    const cached = await readEvalJudgeReceipt(getRun(runId) ?? run);
    if (cached) {
      if (cached.contextId) {
        await withNativeReviewMutation(() =>
          upsertAgentContext(runId, 'review', {
            id: cached.contextId,
            status: 'complete',
            reviewResultValidatedAt: cached.completedAt,
            deliveryBaselineRef: run.engineState?.evalExperiment?.blind?.firstOutput?.headSha,
          }),
        );
        await persistRunNow(getRun(runId)!, 'eval judge receipt recovered');
        const { stopSettledReviewer } = await import('../native-review-agent.js');
        await stopSettledReviewer(runId, cached.contextId);
      }
      return withFixTurn(cached.result);
    }
    const completed = await executeOwnedReview(runId, slotId, options);
    if (run.engineState?.evalExperiment)
      await withNativeReviewMutation(() => recordEvalJudgeResult(getRun(runId) ?? run, completed));
    return withFixTurn(completed);
  });
  // Pipeline and publication reviews both end here: a pass is what was reviewed.
  if (result.verdict === 'pass' && !result.skipped) {
    await recordReviewedInputs(runId).catch((err: Error) =>
      console.warn(
        `[review] run ${runId.slice(0, 8)} — reviewed inputs not recorded: ${err.message}`,
      ),
    );
  }
  return result;
}

function buildFirstPassResult(
  plan: ReviewExecutionPlan,
  result: ReviewAgentResult,
  attempts: ReviewAttempt[],
  firstRetryCount: number,
  kind: 'incomplete' | 'terminal',
): ReviewResult {
  const base = {
    runner: plan.reviewRunner,
    model: plan.model,
    effort: effortRecordedByReview(result, plan.effort),
    retryCount: firstRetryCount,
    validationDepth: plan.validationDepth,
    usage: result.usage,
    mode: result.mode,
    reviewId: result.reviewId,
    session: result.session,
    reviewerSessionId: result.reviewerSessionId,
    reviewSnapshot: result.reviewSnapshot,
    attempts,
    durationMs: Date.now() - plan.start,
  };
  if (kind === 'incomplete') {
    return {
      ...base,
      skipped: true,
      reason: 'no-feedback-file',
      timeline: attempts.flatMap((attempt) => attempt.timeline ?? []),
    };
  }
  return {
    ...base,
    verdict: result.verdict,
    issues: plan.evalJudge ? result.issues : [],
    timeline: result.timeline,
    ...(plan.evalJudge ? { maxRetries: 0 } : {}),
  };
}

async function runFirstReviewPass(
  plan: ReviewExecutionPlan,
  run: Run,
  options: ReviewOptions,
  onReusableResult: () => void,
): Promise<ReviewResult> {
  const {
    vars,
    taskDir,
    slotId,
    runId,
    start,
    evalJudge,
    workerRunner,
    reviewRunner,
    model,
    effort,
    maxRetries,
    validationDepth,
    artifactScope,
    mode,
    reviewId,
    reviewTimeoutMs,
    retryOf,
    refunded,
  } = plan;
  debugReviewLog(
    `[review] run ${runId.slice(0, 8)} — spawning review agent (${reviewRunner}/${model}, timeout ${reviewTimeoutMs / 60_000}min)`,
  );
  const priorAttempts = options.priorAttempts ?? options.resumeFromResult?.attempts ?? [];
  // A restart can re-enter REVIEW while its reviewer still runs. Continue at that reviewer's
  // loop and lineage, which reattaches to it and reuses its round, instead of a fresh pass.
  const live =
    refunded ??
    (options.publicationReview
      ? undefined
      : liveNativeReviewer(getRun(runId) ?? run, {
          runner: reviewRunner,
          model,
          taskDir,
          artifactScope,
        }));
  const firstLoopNumber = live?.reviewLoopNumber ?? (priorAttempts.at(-1)?.loopNumber ?? 0) + 1;
  // Each loop after the first followed one fix.
  const firstRetryCount = live ? firstLoopNumber - 1 : 0;
  if (live)
    console.log(
      `[review] run ${runId.slice(0, 8)} — reattaching to running reviewer ${live.id} (loop ${firstLoopNumber})`,
    );
  const result = await runReviewAgent(
    vars,
    reviewRunner,
    model,
    taskDir,
    slotId,
    runId,
    reviewTimeoutMs,
    firstLoopNumber,
    validationDepth,
    artifactScope,
    mode,
    effort,
    live?.reviewId ?? reviewId,
    refunded && retryOf ? { ...retryOf, retryContextId: refunded.id } : options.rereview,
  );
  const attempts = [...priorAttempts, reviewAttemptFromResult(result, firstLoopNumber)];

  if (result.incomplete) {
    console.warn(
      `[review] run ${runId.slice(0, 8)} — INCOMPLETE: agent exited without writing feedback`,
    );
    return buildFirstPassResult(plan, result, attempts, firstRetryCount, 'incomplete');
  }

  // A pass or issues verdict is a valid review generation. Keep that
  // reviewer claim for an explicit continuation even if worker-fix delivery
  // later fails; launch/timeout/invalid-artifact failures never set this.
  onReusableResult();

  if (result.verdict === 'pass' || evalJudge) {
    debugReviewLog(
      `[review] run ${runId.slice(0, 8)} — ${result.verdict.toUpperCase()} (${Date.now() - start}ms)`,
    );
    return buildFirstPassResult(plan, result, attempts, firstRetryCount, 'terminal');
  }

  const retryResult = await runReviewRetryLoop({
    vars,
    taskDir,
    slotId,
    runId,
    start,
    workerRunner,
    reviewRunner,
    model,
    effort,
    maxRetries,
    reviewTimeoutMs,
    reviewResult: result,
    priorAttempts: attempts,
    retryCount: firstRetryCount,
    validationDepth,
    artifactScope,
    mode,
  });
  return {
    ...retryResult,
    usage: retryResult.attempts?.at(-1)?.usage ?? retryResult.usage,
    runner: reviewRunner,
    model,
    effort: effortRecordedByReview(retryResult, effort),
  };
}

/**
 * A restarted eval fix turn whose send already left. Its worker gets no second turn: a fix the
 * worker ended, however it did, continues at its re-review, reattaching to a live reviewer. One
 * that has no end keeps the findings.
 */
async function resumeSpentEvalFixTurn(
  plan: ReviewExecutionPlan,
  run: Run,
  options: ReviewOptions,
  onReusableResult: () => void,
): Promise<ReviewResult | undefined> {
  const first = options.resumeFromResult;
  const spent = plan.evalJudge && first ? evalFixContext(getRun(plan.runId) ?? run) : undefined;
  if (!first || !spent) return undefined;
  const ended = spent.status === 'complete' ? undefined : await endedFixSignal(run, spent);
  if (spent.status !== 'complete' && !ended)
    return { ...first, retryCount: 1, reason: FIX_TURN_LOST };
  let reviewed: ReviewResult;
  try {
    reviewed = await runFirstReviewPass(
      { ...plan, mode: 'warm' },
      run,
      { ...options, rereview: reReviewContinuation(first) },
      onReusableResult,
    );
  } catch (error) {
    if (!(error instanceof UncommittedReviewFixError)) throw error;
    // As without a restart: an uncommitted fix cannot be re-reviewed, so it ends blocked.
    return { ...first, verdict: 'blocked', reason: ended?.reason ?? error.message };
  }
  return ended?.status === 'blocked' ? keepWorkerBlock(reviewed, ended.reason) : reviewed;
}

async function executeOwnedReview(
  runId: string,
  slotId: string,
  options: ReviewOptions,
): Promise<ReviewResult> {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  const prepared = await prepareReviewExecutionPlan(run, runId, slotId, options);
  if ('skipped' in prepared) return prepared.skipped;
  const { plan } = prepared;
  let hasReusableReviewResult =
    options.resumeFromResult?.verdict === 'pass' || options.resumeFromResult?.verdict === 'issues';
  let reviewError: unknown;
  try {
    const recoveredFixResult = plan.refunded
      ? null
      : await recoverReviewFixPass({
          vars: plan.vars,
          taskDir: plan.taskDir,
          slotId: plan.slotId,
          runId: plan.runId,
          start: plan.start,
          reviewRunner: plan.reviewRunner,
          model: plan.model,
          effort: plan.effort,
          workerRunner: plan.workerRunner,
          maxRetries: plan.maxRetries,
          reviewTimeoutMs: plan.reviewTimeoutMs,
          validationDepth: plan.validationDepth,
          artifactScope: plan.artifactScope,
          mode: plan.mode,
          reviewId: plan.reviewId,
          findingsArtifactScope: plan.artifactScope,
          ...(options.reservedFixPass
            ? {
                reservedFixPass: {
                  ...options.reservedFixPass,
                  retryCount: options.resumeFromResult?.retryCount ?? 1,
                },
              }
            : {}),
        });
    if (recoveredFixResult) {
      hasReusableReviewResult =
        recoveredFixResult.verdict === 'pass' ||
        recoveredFixResult.verdict === 'issues' ||
        recoveredFixResult.attempts?.some(
          (attempt) => attempt.verdict === 'pass' || attempt.verdict === 'issues',
        ) === true;
      return {
        ...recoveredFixResult,
        usage: recoveredFixResult.attempts?.at(-1)?.usage ?? recoveredFixResult.usage,
        runner: plan.reviewRunner,
        model: plan.model,
        effort: plan.effort,
      };
    }

    const resumed = await resumeSpentEvalFixTurn(plan, run, options, () => {
      hasReusableReviewResult = true;
    });
    if (resumed) return resumed;

    if (options.resumeFromResult && !plan.refunded) {
      return await resumeReviewFromRecordedResult(plan, options);
    }

    return await runFirstReviewPass(plan, run, options, () => {
      hasReusableReviewResult = true;
    });
  } catch (err) {
    reviewError = err;
    throw err;
  } finally {
    // Completed reviewer sessions can be explicitly continued from the human gate, but
    // only after a valid review generation. A failed launch, timeout, or invalid
    // terminal artifact must not leave a claimable reviewer session behind. Other lineages of
    // this run keep theirs. When a same-run warm re-review fails with a recoverable
    // infrastructure/capacity error before claiming the retained session, preserve the
    // untouched non-busy session so replay can continue the validated baseline.
    if (!shouldRetainCompletedReviewer(hasReusableReviewResult)) {
      const preserveUntouchedRetained =
        isRecoverableReviewInfrastructureError(reviewError) ||
        isReviewerCapacityError(reviewError) ||
        isRecoverableReviewStartupError(reviewError);
      invalidateWarmReviewerSessions(
        runId,
        plan.reviewRunner,
        plan.reviewId ?? undefined,
        preserveUntouchedRetained ? { busyOnly: true } : undefined,
      );
    }
  }
}
