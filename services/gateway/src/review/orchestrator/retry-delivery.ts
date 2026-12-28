import {
  type ReviewAttempt,
  type ReviewValidationDepth,
  type WorkerSignal,
} from '@farmslot/protocol';

import { awaitReviewFixSignal } from '../../run-engine/review-fix-wait.js';
import { RUNNER_LAUNCH_READY_TIMEOUT_MS } from '../../runners/launch-command.js';
import { getRunnerDefinition } from '../../runners/registry.js';
import {
  assertNativeReviewOperationCurrent,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { type ReviewAgentResult } from '../review-agent.js';
import { noteReviewFixInputsAtLaunch } from '../reviewed-inputs.js';
import { debugReviewLog } from '../snapshots.js';

import { undeliveredReviewFixResult } from './fix-completion.js';
import { reviewFixHasActivity } from './fix-signals.js';
import { type ReviewRetryDeps } from './retry-deps.js';
import {
  FEEDBACK_TIMEOUT_MS,
  resolveWorkerModel,
  REVIEW_FIX_DELIVERY_UNCONFIRMED,
  REVIEW_FIX_RELAUNCH_CTX_PCT,
  ReviewFixDeliveryError,
  type ReviewResult,
  RunnerOutOfQuotaError,
  type SlotVars,
} from './types.js';

function buildRelaunchSkippedResult(opts: {
  result: ReviewAgentResult;
  validationDepth: ReviewValidationDepth;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  start: number;
}): ReviewResult {
  const { result, validationDepth, attempts, retryCount, maxRetries, start } = opts;
  return {
    verdict: 'issues',
    issues: result.issues,
    validationDepth,
    usage: result.usage,
    mode: result.mode,
    reviewId: result.reviewId,
    session: result.session,
    reviewerSessionId: result.reviewerSessionId,
    reviewSnapshot: result.reviewSnapshot,
    attempts,
    retryCount,
    maxRetries,
    // These findings never reached a worker. A `feedbackSent` carried over
    // from an earlier generation would make recovery skip continuation.
    feedbackSent: false,
    recoveryContinuationPending: true,
    durationMs: Date.now() - start,
  };
}

export async function ensureWorkerReadyForFixPass(opts: {
  vars: SlotVars;
  runId: string;
  workerRunner: string;
  model: string;
  result: ReviewAgentResult;
  validationDepth: ReviewValidationDepth;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  start: number;
  deps: ReviewRetryDeps;
}): Promise<ReviewResult | null> {
  const {
    vars,
    runId,
    workerRunner,
    model,
    result,
    validationDepth,
    attempts,
    retryCount,
    maxRetries,
    start,
    deps,
  } = opts;
  let workerAlive = await deps.isWorkerAlive(vars, workerRunner, runId);
  if (!workerAlive) {
    console.log(`[review] run ${runId.slice(0, 8)} — worker exited, re-launching primary worker`);
    const run = deps.getRun(runId);
    workerAlive = await deps.relaunchWorkerForFix(
      vars,
      workerRunner,
      run?.metrics.model ?? model,
      runId,
    );
    if (!workerAlive) {
      console.warn(
        `[review] run ${runId.slice(0, 8)} — failed to re-launch worker, skipping feedback`,
      );
      return buildRelaunchSkippedResult({
        result,
        validationDepth,
        attempts,
        retryCount,
        maxRetries,
        start,
      });
    }
  }

  // A context-saturated session silently swallows delivered prompts:
  // relaunch a fresh worker before spending a fix pass on it.
  const ctxPct = (await deps.getWorkerContextPct?.(vars, workerRunner, runId)) ?? null;
  if (ctxPct != null && ctxPct >= REVIEW_FIX_RELAUNCH_CTX_PCT) {
    console.log(
      `[review] run ${runId.slice(0, 8)} — worker context at ${ctxPct}% (≥${REVIEW_FIX_RELAUNCH_CTX_PCT}%), relaunching fresh worker before fix delivery`,
    );
    const run = deps.getRun(runId);
    const relaunched = await deps.relaunchWorkerForFix(
      vars,
      workerRunner,
      run?.metrics.model ?? model,
      runId,
    );
    if (!relaunched) {
      console.warn(
        `[review] run ${runId.slice(0, 8)} — failed to re-launch high-context worker, skipping feedback`,
      );
      return buildRelaunchSkippedResult({
        result,
        validationDepth,
        attempts,
        retryCount,
        maxRetries,
        start,
      });
    }
  }
  return null;
}

export type FixFeedbackDeliveryOutcome =
  | {
      delivered: true;
      fixBaseSha: string | null;
      fixSignalBaseline: string;
      fixTurnToken: string | undefined;
      fixDeliveryDeferred: boolean;
    }
  | { delivered: false; earlyResult: ReviewResult };

export async function deliverFixFeedbackWithRelaunch(opts: {
  vars: SlotVars;
  taskDir: string;
  runId: string;
  workerRunner: string;
  model: string;
  result: ReviewAgentResult;
  validationDepth: ReviewValidationDepth;
  artifactScope: string | null;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  start: number;
  deps: ReviewRetryDeps;
}): Promise<FixFeedbackDeliveryOutcome> {
  const {
    vars,
    taskDir,
    runId,
    workerRunner,
    model,
    result,
    validationDepth,
    artifactScope,
    attempts,
    retryCount,
    maxRetries,
    start,
    deps,
  } = opts;
  // Send feedback to the primary worker. Each pass clears the previous fix
  // signal and waits on a fresh baseline, so every retry gets its own timeout.
  let fixBaseSha: string | null = null;
  try {
    fixBaseSha = await deps.captureHeadSha(vars);
  } catch (err) {
    debugReviewLog(
      `[review] run ${runId.slice(0, 8)} — failed to capture fix base SHA: ${(err as Error).message}`,
    );
  }
  try {
    await withNativeReviewMutation(() => noteReviewFixInputsAtLaunch(runId));
    const delivery = await deps.sendFeedbackToWorker(
      vars,
      result.issues,
      taskDir,
      runId,
      fixBaseSha,
      artifactScope,
    );
    return {
      delivered: true,
      fixBaseSha,
      fixSignalBaseline: delivery.signalBaseline,
      fixTurnToken: delivery.turnToken,
      fixDeliveryDeferred: false,
    };
  } catch (error) {
    if (!(error instanceof ReviewFixDeliveryError)) throw error;
    let deliveryError: unknown = error;
    // A relaunched session would hit the same quota, so the findings wait for a person.
    const outOfQuota = error instanceof RunnerOutOfQuotaError;
    console.warn(
      `[review] run ${runId.slice(0, 8)} — retained worker rejected the fix task; ${outOfQuota ? 'runner out of quota, preserving the findings without a relaunch' : 'relaunching once before preserving the findings'}`,
    );
    const run = deps.getRun(runId);
    const fixContext = run?.agentContexts?.find(
      (context) => context.role === 'review-fix' && context.taskFile,
    );
    const relaunched =
      !outOfQuota &&
      (await deps.relaunchWorkerForFix(
        vars,
        workerRunner,
        resolveWorkerModel(run, workerRunner, model),
        runId,
      ));
    if (relaunched) {
      const relaunchedFixContext =
        deps
          .getRun(runId)
          ?.agentContexts?.find((context) => context.role === 'review-fix' && context.taskFile) ??
        fixContext;
      if (relaunchedFixContext) {
        // The relaunch recorded what it handed over: its marker says whether a send remains.
        const delivery = await deps.resumeFixPromptDelivery(vars, runId, relaunchedFixContext);
        if (delivery.status === 'delivered' || delivery.status === 'deferred') {
          // Deferred acknowledgement is uncertain: the fresh worker may already
          // be fixing. Keep observing its signal instead of failing the run.
          return {
            delivered: true,
            fixBaseSha,
            fixSignalBaseline: '',
            fixTurnToken: delivery.status === 'delivered' ? delivery.turnToken : undefined,
            fixDeliveryDeferred: delivery.status === 'deferred',
          };
        }
        deliveryError = new Error(`fresh-worker fix delivery ${delivery.status}`);
      }
    }
    const message = deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
    console.warn(
      `[review] run ${runId.slice(0, 8)} — preserving ${result.issues.length} reviewer finding(s) after fix delivery failed: ${message}`,
    );
    return {
      delivered: false,
      earlyResult: await undeliveredReviewFixResult({
        result: { ...result, validationDepth },
        reason: message,
        run: deps.getRun(runId),
        attempts,
        retryCount,
        maxRetries,
        start,
      }),
    };
  }
}

export async function waitForReviewFixSignal(opts: {
  vars: SlotVars;
  taskDir: string;
  runId: string;
  workerRunner: string;
  fixSignalBaseline: string;
  fixTurnToken: string | undefined;
  fixDeliveryDeferred: boolean;
  retryCount: number;
  deps: ReviewRetryDeps;
}): Promise<{
  fixSignal: WorkerSignal | undefined;
  deferredWorkerWasActive: boolean;
  fixCompletedAt: string;
}> {
  const {
    vars,
    taskDir,
    runId,
    workerRunner,
    fixSignalBaseline,
    fixTurnToken,
    fixDeliveryDeferred,
    deps,
  } = opts;
  let deferredWorkerWasActive = false;
  const fixHasActivity = () =>
    (deps.fixHasActivity ?? reviewFixHasActivity)(vars, runId, workerRunner, fixTurnToken);
  const timing = getRunnerDefinition(workerRunner, deps.getRun(runId)?.scripted).feedbackTiming;
  // Only a confirmed delivery leaves the drain census; see awaitReviewFixSignal.
  let fixSignal = await awaitReviewFixSignal(
    runId,
    fixDeliveryDeferred ? undefined : fixTurnToken,
    opts.retryCount,
    () =>
      deps.waitForWorkerSignal(
        vars,
        taskDir,
        fixDeliveryDeferred
          ? (timing?.launchMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS)
          : (timing?.inactivityMs ?? FEEDBACK_TIMEOUT_MS),
        fixSignalBaseline,
        fixDeliveryDeferred ? undefined : fixHasActivity,
        undefined,
        undefined,
        timing?.pollMs,
      ),
  );
  assertNativeReviewOperationCurrent();
  if (!fixSignal && fixDeliveryDeferred && (await fixHasActivity())) {
    assertNativeReviewOperationCurrent();
    // A fresh worker may have accepted the prompt without its acknowledgement reaching us.
    // Its activity keeps the normal fix wait alive; only its fix signal confirms delivery.
    deferredWorkerWasActive = true;
    const activeTiming = getRunnerDefinition(
      workerRunner,
      deps.getRun(runId)?.scripted,
    ).feedbackTiming;
    fixSignal = await deps.waitForWorkerSignal(
      vars,
      taskDir,
      activeTiming?.inactivityMs ?? FEEDBACK_TIMEOUT_MS,
      fixSignalBaseline,
      fixHasActivity,
      undefined,
      undefined,
      activeTiming?.pollMs,
    );
  }
  const fixCompletedAt = new Date().toISOString();
  assertNativeReviewOperationCurrent();
  return { fixSignal, deferredWorkerWasActive, fixCompletedAt };
}

export async function handleFixSignalTimeout(opts: {
  runId: string;
  slotId: string;
  result: ReviewAgentResult;
  validationDepth: ReviewValidationDepth;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  feedbackSent: boolean;
  fixDeliveryDeferred: boolean;
  deferredWorkerWasActive: boolean;
  start: number;
  deps: ReviewRetryDeps;
}): Promise<ReviewResult | null> {
  const {
    runId,
    slotId,
    result,
    validationDepth,
    attempts,
    retryCount,
    maxRetries,
    feedbackSent,
    fixDeliveryDeferred,
    deferredWorkerWasActive,
    start,
    deps,
  } = opts;
  console.warn(`[review] run ${runId.slice(0, 8)} — timeout waiting for worker fix`);
  await deps.markAgentContextStatus(runId, 'review-fix', 'failed');
  await deps.unwatchContext(slotId, 'review-fix');
  if (fixDeliveryDeferred) {
    const undelivered = await undeliveredReviewFixResult({
      result,
      reason: deferredWorkerWasActive
        ? 'Review-fix delivery remained unconfirmed after the worker activity wait expired'
        : REVIEW_FIX_DELIVERY_UNCONFIRMED,
      run: deps.getRun(runId),
      attempts,
      retryCount,
      maxRetries,
      start,
    });
    return { ...undelivered, fixDeliveryUnconfirmed: true };
  }
  if (retryCount >= maxRetries) {
    return {
      verdict: 'issues',
      issues: result.issues,
      validationDepth,
      usage: result.usage,
      mode: result.mode,
      reviewId: result.reviewId,
      session: result.session,
      reviewerSessionId: result.reviewerSessionId,
      reviewSnapshot: result.reviewSnapshot,
      attempts,
      retryCount,
      maxRetries,
      feedbackSent,
      durationMs: Date.now() - start,
    };
  }
  return null;
}
