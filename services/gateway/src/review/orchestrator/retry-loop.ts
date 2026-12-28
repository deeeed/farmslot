import {
  type ReviewAttempt,
  type ReviewMode,
  type ReviewValidationDepth,
} from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { admitEvalFixRound } from '../../evals/fix-turn.js';
import { StepDrainAbandonedError } from '../../run-engine/drain-admission.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import { getRun } from '../../runs/store.js';
import { REVIEW_FIX_CHECKLIST_TARGET, slotTaskRelPath } from '../../tasks/checklist-target.js';
import { finishReviewCleanup } from '../cleanup.js';
import {
  assertNativeReviewOperationCurrent,
  nativeReviewOperationIsCurrent,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { type ReviewAgentResult } from '../review-agent.js';
import { reviewNoVerdictCapReason, runReviewRoundBudget } from '../review-round-budget.js';
import { reviewAttemptFromResult } from '../snapshots.js';

import { reviewLoopChurnReason } from './convergence-guard.js';
import { reviewFixTurnIsActive } from './fix-signals.js';
import {
  deliverFixFeedbackWithRelaunch,
  ensureWorkerReadyForFixPass,
  handleFixSignalTimeout,
  waitForReviewFixSignal,
} from './retry-delivery.js';
import { PRODUCTION_DEPS, type ReviewRetryDeps } from './retry-deps.js';
import { buildRetryLoopTerminalResult, runPostFixReReview } from './retry-rereview.js';
import { type ReservedFixPass, type ReviewResult, type SlotVars } from './types.js';

export interface RunReviewRetryLoopOpts {
  vars: SlotVars;
  taskDir: string;
  slotId: string;
  runId: string;
  start: number;
  workerRunner: string;
  reviewRunner: string;
  model: string;
  effort?: string | null;
  maxRetries: number;
  reviewTimeoutMs: number;
  reviewResult: ReviewAgentResult;
  retryCount: number;
  validationDepth: ReviewValidationDepth;
  artifactScope?: string | null;
  mode?: ReviewMode;
  feedbackAlreadySent?: boolean;
  priorAttempts?: ReviewAttempt[];
  reservedFixPass?: ReservedFixPass;
  /** The first pass continues an operator's Continue Fixing or Send back. */
  operatorRequested?: boolean;
  deps?: ReviewRetryDeps;
}

interface SingleFixPassOpts {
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
  fixBaseSha: string | null;
  fixSignalBaseline: string;
  fixTurnToken: string | undefined;
  fixDeliveryDeferred: boolean;
  fixStartedAt: string;
  acknowledgeReservedDelivery: (() => void) | undefined;
  deps: ReviewRetryDeps;
}

async function updateStatusAfterFixDelivery(opts: {
  vars: SlotVars;
  runId: string;
  workerRunner: string;
  reviewGeneration: number;
  fixTurnToken: string | undefined;
  fixDeliveryDeferred: boolean;
  issueCount: number;
  retryCount: number;
  maxRetries: number;
  deps: ReviewRetryDeps;
}): Promise<void> {
  // A pane reaction or signal baseline cannot establish fix acceptance.
  // Only this delivery's exact structured turn may report fixing.
  const fixActive = Boolean(
    opts.fixTurnToken &&
    (await (opts.deps.fixTurnIsActive ?? reviewFixTurnIsActive)(
      opts.vars,
      opts.runId,
      opts.workerRunner,
      opts.fixTurnToken,
    )),
  );
  if (opts.deps.setRunStatus) {
    if (runSupersededSince(opts.deps.getRun(opts.runId), opts.reviewGeneration))
      throw new Error('Review fix was superseded before its state update');
    opts.deps.setRunStatus(opts.runId, fixActive ? 'fixing' : 'reconciling');
  }
  opts.deps.setProgressDetail?.(
    opts.runId,
    opts.fixDeliveryDeferred
      ? `Reviewer found ${opts.issueCount} issue(s); fix delivery unconfirmed, watching REVIEW-FIX-SIGNAL...`
      : `Reviewer found ${opts.issueCount} issue(s); worker applying fixes (${opts.retryCount}/${opts.maxRetries})...`,
  );
  console.log(
    `[review] run ${opts.runId.slice(0, 8)} — ${opts.fixDeliveryDeferred ? 'fix delivery deferred' : 'feedback sent to worker'}, waiting for fix signal`,
  );
}

async function runSingleFixAndReReviewPass(
  opts: SingleFixPassOpts,
): Promise<
  | { outcome: 'early'; result: ReviewResult }
  | { outcome: 'continue' }
  | { outcome: 'next'; result: ReviewAgentResult }
> {
  const nextLoopNumber = (opts.attempts.at(-1)?.loopNumber ?? opts.retryCount) + 1;
  // Watch the fix task for progress
  const fixTaskPath = slotTaskRelPath(
    opts.vars,
    opts.taskDir,
    REVIEW_FIX_CHECKLIST_TARGET.checklist,
  );
  const fixWatcher = opts.deps.startProgressWatcher(opts.vars, fixTaskPath, opts.runId, 'Fix');
  let fixFailure: unknown;
  try {
    const { fixSignal, deferredWorkerWasActive, fixCompletedAt } =
      await waitForReviewFixSignal(opts);
    if (fixSignal) opts.acknowledgeReservedDelivery?.();
    if (!fixSignal) {
      const timeoutResult = await handleFixSignalTimeout({
        ...opts,
        deferredWorkerWasActive,
      });
      return timeoutResult ? { outcome: 'early', result: timeoutResult } : { outcome: 'continue' };
    }
    const postFix = await runPostFixReReview({
      ...opts,
      nextLoopNumber,
      fixCompletedAt,
      fixSignal,
    });
    if (postFix.earlyResult) return { outcome: 'early', result: postFix.earlyResult };
    return { outcome: 'next', result: postFix.nextResult! };
  } catch (error) {
    fixFailure = error;
    throw error;
  } finally {
    const parentRun = opts.deps.getRun(opts.runId);
    await finishReviewCleanup(fixFailure, [
      () => fixWatcher.stop(),
      async () => {
        // Given up before the step was admitted again: recovery restores the checklist instead.
        if (!nativeReviewOperationIsCurrent() || fixFailure instanceof StepDrainAbandonedError)
          return;
        await withNativeReviewMutation(() =>
          opts.deps.restoreWorkerChecklistTargetFromSlot(
            opts.vars,
            opts.taskDir,
            parentRun
              ? { flowType: parentRun.flowType, mode: parentRun.mode ?? undefined }
              : undefined,
          ),
        );
      },
    ]);
  }
}

export async function runReviewRetryLoop(opts: RunReviewRetryLoopOpts): Promise<ReviewResult> {
  const artifactScope = opts.artifactScope ?? null;
  const mode = opts.mode ?? resolveReviewMode();
  const deps = opts.deps ?? PRODUCTION_DEPS;
  const reviewGeneration = deps.getRun(opts.runId)?.engineState?.generation ?? 0;
  let result = opts.reviewResult;
  let retryCount = opts.retryCount;
  let feedbackSent = opts.feedbackAlreadySent ?? false;
  const attempts: ReviewAttempt[] =
    opts.priorAttempts && opts.priorAttempts.length > 0
      ? [...opts.priorAttempts]
      : [reviewAttemptFromResult(result, retryCount + 1)];

  let roundLimitReason: string | undefined;
  let capReason: string | undefined;
  let reserved = opts.reservedFixPass;
  let operatorPass = opts.operatorRequested ?? false;
  while (
    result.verdict === 'issues' &&
    result.issues.length > 0 &&
    (reserved !== undefined || retryCount < opts.maxRetries)
  ) {
    assertNativeReviewOperationCurrent();
    const budgetRun = getRun(opts.runId);
    const budget = budgetRun ? await runReviewRoundBudget(budgetRun) : undefined;
    if (budget?.remaining === 0) {
      roundLimitReason = budget.diagnosis;
      break;
    }
    // The no-verdict cap and convergence guard stop automatic re-reviews, not an operator pass.
    capReason = !operatorPass
      ? ((budgetRun ? await reviewNoVerdictCapReason(budgetRun) : undefined) ??
        reviewLoopChurnReason(attempts))
      : undefined;
    // Every round's findings reach a blind worker, so every round is checked, not only the first.
    capReason ??= await admitEvalFixRound(opts.runId, result.issues, { attempts, retryCount });
    if (capReason) break;
    operatorPass = false;
    console.log(
      `[review] run ${opts.runId.slice(0, 8)} — ${result.issues.length} issue(s) found (retry ${retryCount + 1}/${opts.maxRetries})`,
    );
    const workerNotReady = await ensureWorkerReadyForFixPass({
      ...opts,
      result,
      attempts,
      retryCount,
      deps,
    });
    if (workerNotReady) return workerNotReady;

    const delivery = await deliverFixFeedbackWithRelaunch({
      ...opts,
      result,
      artifactScope,
      attempts,
      retryCount,
      deps,
    });
    if (!delivery.delivered) return delivery.earlyResult;

    const fixStartedAt = new Date().toISOString();
    // A reserved pass was charged before delivery; any later pass spends the budget here.
    let acknowledgeReservedDelivery: (() => void) | undefined;
    if (reserved) {
      // Deferred acknowledgement is uncertain until this pass's own fix signal arrives.
      if (delivery.fixDeliveryDeferred) acknowledgeReservedDelivery = reserved.onDelivered;
      else reserved.onDelivered?.();
      reserved = undefined;
    } else retryCount += 1;
    feedbackSent = true;
    await updateStatusAfterFixDelivery({
      ...opts,
      reviewGeneration,
      fixTurnToken: delivery.fixTurnToken,
      fixDeliveryDeferred: delivery.fixDeliveryDeferred,
      issueCount: result.issues.length,
      retryCount,
      deps,
    });
    const pass = await runSingleFixAndReReviewPass({
      ...opts,
      effort: opts.effort,
      reviewGeneration,
      artifactScope,
      mode,
      result,
      attempts,
      retryCount,
      feedbackSent,
      fixBaseSha: delivery.fixBaseSha,
      fixSignalBaseline: delivery.fixSignalBaseline,
      fixTurnToken: delivery.fixTurnToken,
      fixDeliveryDeferred: delivery.fixDeliveryDeferred,
      fixStartedAt,
      acknowledgeReservedDelivery,
      deps,
    });
    if (pass.outcome === 'early') return pass.result;
    if (pass.outcome === 'next') result = pass.result;
  }

  return buildRetryLoopTerminalResult({
    ...opts,
    result,
    attempts,
    retryCount,
    feedbackSent,
    roundLimitReason,
    capReason,
  });
}
