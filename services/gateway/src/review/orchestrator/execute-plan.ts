import {
  type AgentContext,
  isPipelineRepairVisualReviewInput,
  type ReviewMode,
  type ReviewValidationDepth,
  type Run,
} from '@farmslot/protocol';
import {
  executionModelFromSelection,
  resolveReviewMode,
  runnerDefersOmittedEffort,
  workerModelFromSelection,
} from '@farmslot/review-dispatch';

import { loadSlotVars } from '../../core/config.js';
import { EVAL_REVIEW_SCOPE } from '../../evals/fix-turn.js';
import { normalizeRunner } from '../../runners/registry.js';
import { getRun } from '../../runs/store.js';
import { replayedRereview } from '../replay-continuation.js';
import {
  refundedNativeReviewer,
  type ReReviewContinuation,
  reReviewContinuation,
  type ReviewAgentResult,
} from '../review-agent.js';
import { debugReviewLog } from '../snapshots.js';
import { getReviewConfig, resolveWorkerTaskDir } from '../templates.js';

import {
  resolveReviewMaxRetries,
  resolveReviewRunnerModel,
  shouldSkipForDisabledReviewConfig,
} from './policy.js';
import { runReviewRetryLoop } from './retry-loop.js';
import {
  DEFAULT_REVIEW_TIMEOUT_MIN,
  type ReviewOptions,
  type ReviewResult,
  type SlotVars,
} from './types.js';

export interface ReviewExecutionPlan {
  vars: SlotVars;
  taskDir: string;
  slotId: string;
  runId: string;
  start: number;
  evalJudge: boolean;
  configuredMaxRetries: number | undefined;
  workerRunner: string;
  reviewRunner: string;
  model: string;
  effort: string | null;
  maxRetries: number;
  validationDepth: ReviewValidationDepth;
  artifactScope: string | null;
  mode: ReviewMode;
  reviewId: string | undefined;
  reviewTimeoutMs: number;
  retryOf: ReReviewContinuation | undefined;
  refunded: AgentContext | undefined;
  rereview: ReReviewContinuation | undefined;
}

function resolveEffortAndReviewId(opts: {
  run: Run;
  runId: string;
  evalJudge: boolean;
  reviewRunner: string;
  model: string;
  mode: ReviewMode;
  requestedEffort: string | null;
  explicitReviewId: string | null | undefined;
}): { effort: string | null; reviewId: string | undefined } {
  const { run, runId, evalJudge, reviewRunner, model, mode, requestedEffort, explicitReviewId } =
    opts;
  const effortSelection = {
    runner: reviewRunner,
    model,
    effort: requestedEffort ?? null,
    mode,
  };
  // Warm keeps the recorded effort. An omitted Claude or Pi effort stays omitted here so
  // recovery can read the admitted context and Pi resolves against the execution node's catalog.
  const effort =
    mode === 'warm' || runnerDefersOmittedEffort(reviewRunner)
      ? (workerModelFromSelection(effortSelection).effort ?? null)
      : (executionModelFromSelection(effortSelection).effort ?? null);
  const primaryContext = run.reviewContext ?? run.prWork?.review?.options.reviewContext;
  const reviewId = evalJudge
    ? `eval-first-output-${runId}`
    : (explicitReviewId ??
      (mode === 'warm'
        ? primaryContext?.reviewLineages[0]?.reviewId
        : `pipeline-review-${run.id}`));
  return { effort, reviewId };
}

function findRefundedReviewerForPlan(opts: {
  run: Run;
  runId: string;
  options: ReviewOptions;
  mode: ReviewMode;
  reviewRunner: string;
  model: string;
  taskDir: string;
  artifactScope: string | null;
  reviewId: string | undefined;
  effort: string | null;
}): { retryOf: ReReviewContinuation | undefined; refunded: AgentContext | undefined } {
  const {
    run,
    runId,
    options,
    mode,
    reviewRunner,
    model,
    taskDir,
    artifactScope,
    reviewId,
    effort,
  } = opts;
  // Gate requests carry the validated delta as rereview; fix-loop continuations
  // carry their earlier result. Both must recover the same refunded attempt.
  const retryOf =
    options.rereview ??
    (options.resumeFromResult && reReviewContinuation(options.resumeFromResult));
  const failed =
    mode === 'warm' && retryOf
      ? refundedNativeReviewer(getRun(runId) ?? run, {
          runner: reviewRunner,
          model,
          taskDir,
          artifactScope,
          reviewId,
          effort,
        })
      : undefined;
  const repairInput = failed?.pipelineVisualReviewInput;
  const ownsRepair =
    options.reservedFixPass?.repairId &&
    repairInput &&
    isPipelineRepairVisualReviewInput(repairInput) &&
    repairInput.repairId === options.reservedFixPass.repairId;
  const refunded = !options.reservedFixPass || ownsRepair ? failed : undefined;
  return { retryOf, refunded };
}

export async function prepareReviewExecutionPlan(
  run: Run,
  runId: string,
  slotId: string,
  options: ReviewOptions,
): Promise<{ plan: ReviewExecutionPlan } | { skipped: ReviewResult }> {
  const evalJudge = Boolean(run.engineState?.evalExperiment);
  if (evalJudge) {
    if (
      options.reservedFixPass ||
      (options.resumeFromResult && !run.engineState?.evalExperiment?.reviewMaxRetries)
    )
      throw new Error('Eval first-output judging has no worker-fix continuation');
    const { readFrozenEvalFirstOutputPackage } = await import('../../evals/package-store.js');
    if (!(await readFrozenEvalFirstOutputPackage(run)))
      throw new Error('Eval judging requires its frozen worker package');
  }

  const config = await getReviewConfig(run.project);
  const requestedEffort = options.effort === undefined ? (config.effort ?? null) : options.effort;
  if (
    run.engineState?.evalExperiment?.review === false ||
    shouldSkipForDisabledReviewConfig(config, { ...options, evalJudge }, run)
  ) {
    debugReviewLog(
      `[review] run ${runId.slice(0, 8)} — disabled for ${run.engineState?.evalExperiment?.review === false ? 'trial' : `project ${run.project}`}`,
    );
    return { skipped: { skipped: true, reason: 'disabled-for-project', retryCount: 0 } };
  }

  const vars = await loadSlotVars(slotId);
  const workerRunner = normalizeRunner(run.metrics.runner);
  const trial = run.engineState?.evalExperiment;
  const { reviewRunner, model } = resolveReviewRunnerModel(config, {
    ...options,
    ...(trial?.reviewRunner ? { reviewRunner: trial.reviewRunner } : {}),
    ...(trial?.reviewModel ? { model: trial.reviewModel } : {}),
  });
  const maxRetries = resolveReviewMaxRetries({
    publicationReview: options.publicationReview,
    configuredMaxRetries: config.max_retries,
    requestedMaxRetries: options.maxRetries,
    evalJudge,
    evalMaxRetries: trial?.reviewMaxRetries,
  });
  // Callers own the review contract: base review records its depth on the step,
  // publication reviews carry theirs on the plan. There is no implicit live default.
  const validationDepth = options.validationDepth ?? options.resumeFromResult?.validationDepth;
  if (!validationDepth)
    throw new Error(`Review for run ${runId} requires an explicit validation depth`);
  const artifactScope = evalJudge ? EVAL_REVIEW_SCOPE : (options.artifactScope ?? null);
  const mode = evalJudge
    ? 'cold'
    : resolveReviewMode({ explicitMode: options.mode, defaultMode: config.mode });
  const { effort, reviewId: requestedReviewId } = resolveEffortAndReviewId({
    run,
    runId,
    evalJudge,
    reviewRunner,
    model,
    mode,
    requestedEffort,
    explicitReviewId: options.reviewId,
  });
  const reviewTimeoutMs = (config.review_timeout_min ?? DEFAULT_REVIEW_TIMEOUT_MIN) * 60_000;
  const start = Date.now();

  // Resolve task dir on the worker repo
  const taskDir = await resolveWorkerTaskDir(vars, run.project, run.taskFile);
  if (!taskDir) {
    debugReviewLog(`[review] run ${runId.slice(0, 8)} — no task dir found`);
    return { skipped: { skipped: true, reason: 'no-task-dir', retryCount: 0 } };
  }

  const { reviewId, rereview } = (await replayedRereview(run, vars, taskDir, {
    ...options,
    mode,
  })) ?? { reviewId: requestedReviewId, rereview: options.rereview };

  const { retryOf, refunded } = findRefundedReviewerForPlan({
    run,
    runId,
    options,
    mode,
    reviewRunner,
    model,
    taskDir,
    artifactScope,
    reviewId,
    effort,
  });

  return {
    plan: {
      vars,
      taskDir,
      slotId,
      runId,
      start,
      evalJudge,
      configuredMaxRetries: config.max_retries,
      workerRunner,
      reviewRunner,
      model,
      effort,
      maxRetries,
      validationDepth,
      artifactScope,
      mode,
      reviewId,
      rereview,
      reviewTimeoutMs,
      retryOf,
      refunded,
    },
  };
}

export async function resumeReviewFromRecordedResult(
  plan: ReviewExecutionPlan,
  options: ReviewOptions,
): Promise<ReviewResult> {
  const resumeFromResult = options.resumeFromResult!;
  if (resumeFromResult.verdict !== 'issues' || !resumeFromResult.issues?.length) {
    return {
      ...resumeFromResult,
      runner: plan.reviewRunner,
      model: plan.model,
      effort: plan.effort,
    };
  }
  const priorAttempts = resumeFromResult.attempts ?? [];
  const priorRetryCount = resumeFromResult.retryCount;
  const previousAttempt = resumeFromResult.attempts?.at(-1);
  const initialReviewResult: ReviewAgentResult = {
    reviewId: resumeFromResult.reviewId ?? plan.reviewId ?? undefined,
    mode: resumeFromResult.mode,
    session: resumeFromResult.session,
    reviewerSessionId: resumeFromResult.reviewerSessionId,
    verdict: 'issues',
    issues: resumeFromResult.issues ?? [],
    validationDepth: resumeFromResult.validationDepth,
    usage: resumeFromResult.usage,
    checklistTiming: previousAttempt?.checklistTiming,
    reviewSnapshot: resumeFromResult.reviewSnapshot,
    fixDelta: resumeFromResult.fixDelta,
    artifactPaths: previousAttempt?.artifactPaths,
    taskProgressArtifactPath: resumeFromResult.taskProgressArtifactPath,
    timeline: resumeFromResult.timeline,
    startedAt: previousAttempt?.startedAt,
    completedAt: previousAttempt?.completedAt,
  };
  const retryResult = await runReviewRetryLoop({
    vars: plan.vars,
    taskDir: plan.taskDir,
    slotId: plan.slotId,
    runId: plan.runId,
    start: plan.start,
    workerRunner: plan.workerRunner,
    reviewRunner: plan.reviewRunner,
    model: plan.model,
    effort: plan.effort,
    // Pipeline review: Continue Fixing authorizes one more pass even
    // when project max_retries is 0. Extra-review stays on the project cap
    // so restart cannot keep raising priorRetryCount+1 forever.
    maxRetries: resolveReviewMaxRetries({
      publicationReview: options.publicationReview,
      configuredMaxRetries: plan.configuredMaxRetries,
      requestedMaxRetries: plan.maxRetries,
      priorRetryCount,
      resume: true,
    }),
    reviewTimeoutMs: plan.reviewTimeoutMs,
    reviewResult: initialReviewResult,
    retryCount: priorRetryCount,
    priorAttempts,
    feedbackAlreadySent: resumeFromResult.feedbackSent,
    validationDepth: plan.validationDepth,
    artifactScope: plan.artifactScope,
    mode: plan.mode,
    ...(options.reservedFixPass ? { reservedFixPass: options.reservedFixPass } : {}),
    // Recorded findings resume only for Continue Fixing, Send back or sent feedback.
    operatorRequested: true,
  });
  return {
    ...retryResult,
    usage: retryResult.attempts?.at(-1)?.usage ?? retryResult.usage,
    runner: plan.reviewRunner,
    model: plan.model,
    effort: plan.effort,
  };
}
