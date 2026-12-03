// review.ts — Automated review step (D7)
// Spawns a second runner session in a new tmux window on the same slot.
// The review agent has full codebase access — can read files, run tsc, execute recipe.
// Writes review-feedback.md; if issues found, feeds back to worker for a fix pass.
import path from 'node:path';

import {
  type AgentContext,
  isInteractiveDevRun,
  isPipelineRepairVisualReviewInput,
  isRecord,
  isTerminalRunStatus,
  isTerminalWorkerSignalStatus,
  PipelineSteps,
  primaryRoleForFlow,
  type ReviewAttempt,
  type ReviewDiffSnapshot,
  type ReviewFixDeltaSnapshot,
  type ReviewIssue,
  type ReviewLoopTimelineSegment,
  type ReviewMode,
  type ReviewSelection,
  type ReviewSessionTrace,
  type ReviewValidationDepth,
  type Run,
  type RunnerSessionUsage,
  type RunStatus,
  type WorkerSignal,
} from '@farmslot/protocol';
import {
  executionModelFromSelection,
  parseReviewSelection,
  resolveReviewMode,
  runnerDefersOmittedEffort,
  workerModelFromSelection,
} from '@farmslot/review-dispatch';

import {
  fixContextStatusForSignal,
  markAgentContextStatus,
  resolveAgentTarget,
  selectAgentContext,
  upsertAgentContext,
} from '../agents/contexts.js';
import { signalFromAttempt } from '../agents/runtime-recovery.js';
import { loadProjectVars, loadSlotVars, resolveProjectRuntimeDir } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { withMachineEnv } from '../core/project-env.js';
import { onSlotReset } from '../core/state.js';
import {
  resolveExactTmuxWindowPane,
  resolveTmuxPaneId,
  respawnTmuxWindowWithCommand,
  shellQuote,
  TMUX_WINDOW_RESPAWN_SETTLE_MS,
} from '../core/tmux.js';
import { readEvalJudgeReceipt, recordEvalJudgeResult } from '../evals/judge.js';
import { writeTextFileOnSlot } from '../methods/dispatch/slot-file-write.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { prepareRetainedRunCapabilities } from '../run-engine/declared-capabilities.js';
import { reportRunnerProgressWarning } from '../run-engine/progress-warning.js';
import { runSupersededSince } from '../run-engine/run-generation.js';
import { captureSessionAtEnd } from '../run-traces/session-capture.js';
import {
  buildLaunchCommand,
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
  RUNNER_LAUNCH_READY_TIMEOUT_MS,
  wrapWorkerShellCommand,
} from '../runners/launch-command.js';
import { resumeNativeWorker } from '../runners/native/worker-recovery.js';
import { readLaunchAckSignalSnapshot } from '../runners/prompt-delivery-evidence.js';
import {
  getRunnerDefinition,
  normalizeRunner,
  readRunnerLaunchBlocker,
  runnerDefaultModel,
  runnerNeedsPostLaunchPrompt,
  runnerRetainedSessionHandoff,
  runnerSupportsInteractivePrompt,
  runnerSupportsModel,
} from '../runners/registry.js';
import { scriptedRelaunchOptions } from '../runners/scripted-config.js';
import { resolvePersistedRunnerSessionBinding } from '../runners/session-process.js';
import { deliverPromptToLiveRunner } from '../runners/session-reactivation.js';
import {
  captureAndRecordRunnerSession,
  clearedRunnerSessionContextPatch,
  recordRunnerSessionForRole,
} from '../runners/session-record.js';
import { getRunnerStatusProvider } from '../runners/status-provider.js';
import { resolveWorkerDispatchPrompt } from '../runners/worker-prompt.js';
import {
  clearRunActiveTaskFile,
  getRun,
  persistRunNow,
  updateRun,
  updateRunStep,
} from '../runs/store.js';
import {
  checklistMarkerCommand,
  restoreWorkerChecklistTargetFromSlot,
  REVIEW_FIX_CHECKLIST_TARGET,
  slotTaskRelPath,
  syncChecklistTargetForRole,
  taskDirRelPath,
} from '../tasks/checklist-target.js';
import { unwatchContext, watchContext } from '../tasks/watcher.js';
import { recoveredFixSignalMatches } from '../tasks/worker-signal-context.js';
import { normalizeWorkerSignal, terminalWorkerSignalFromRaw } from '../tasks/worker-signals.js';

import { finishReviewCleanup } from './cleanup.js';
import { parseReviewIssueBullets } from './issues.js';
import { deliverNativeFix, nativeFixTurnIsActive, prepareNativeFix } from './native-fix.js';
import {
  assertNativeReviewOperationCurrent,
  captureNativeReviewOperationCheck,
  nativeReviewOperationIsCurrent,
  withNativeReviewMutation,
  withNativeReviewOperation,
} from './native-review-operation.js';
import { broadcastReviewRun, initReviewProgress, startProgressWatcher } from './progress.js';
import {
  liveNativeReviewer,
  refundedNativeReviewer,
  type ReReviewContinuation,
  reReviewContinuation,
  type ReviewAgentResult,
  runReviewAgent,
} from './review-agent.js';
import { reviewNoVerdictCapReason, runReviewRoundBudget } from './review-round-budget.js';
import {
  noteReviewFixInputsAtLaunch,
  noteReviewInputsAtLaunch,
  readReviewedInputs,
  recordReviewedInputs,
} from './reviewed-inputs.js';
import {
  invalidateWarmReviewerSessions,
  invalidateWarmReviewerSessionsForSlot,
  persistedWarmReviewerSession,
  reReviewOfStatus,
  reviewLineageId,
  shouldRetainCompletedReviewer,
  warmLineageScope,
  type WarmReviewerSession,
  WarmReviewRefusal,
} from './session-mode.js';
import {
  captureCurrentHeadSha,
  captureCurrentReviewSnapshot,
  captureFixDeltaSnapshot,
  debugReviewLog,
  durationBetween,
  readOptionalSlotFile,
  readPersistedReviewSnapshot,
  removeSlotFiles,
  reviewAttemptFromResult,
} from './snapshots.js';
import { expandReviewFixTemplate, getReviewConfig, resolveWorkerTaskDir } from './templates.js';
import {
  isRecoverableReviewInfrastructureError,
  isRecoverableReviewStartupError,
  isReviewerCapacityError,
} from './terminal-result.js';
import { UncommittedReviewFixError } from './uncommitted-fix-error.js';
import {
  ensureTmuxTargetReadyForRelaunch,
  isWorkerAlive,
  paneHostsRunnerProcess,
  rediscoverAcceptingWorkerPane,
  runnerTurnIsActive,
  runnerTurnLeaseIsActive,
  type WorkerPaneRediscovery,
} from './worker-lifecycle.js';
export { handleReviewFsChanged } from './progress.js';

export interface ReviewResult {
  reviewedInputsFingerprint?: string;
  reviewId?: string;
  mode?: ReviewMode;
  session?: ReviewSessionTrace;
  reviewerSessionId?: string | null;
  skipped?: boolean;
  reason?: string;
  /** The review round budget ran out with findings open (not set by a no-verdict cap stop). */
  maxRetriesExhausted?: boolean;
  /** Why the fix never reached the worker, when that ended the loop. */
  fixDeliveryFailure?: string;
  verdict?: 'pass' | 'issues' | 'blocked';
  issues?: ReviewIssue[];
  reviewSnapshot?: ReviewDiffSnapshot;
  fixDelta?: ReviewFixDeltaSnapshot;
  attempts?: ReviewAttempt[];
  validationDepth?: ReviewValidationDepth;
  usage?: RunnerSessionUsage;
  taskProgressArtifactPath?: string;
  timeline?: ReviewLoopTimelineSegment[];
  runner?: string;
  model?: string;
  effort?: string | null;
  retryCount: number;
  maxRetries?: number;
  feedbackSent?: boolean;
  /** Reviewer findings are valid, but their worker fix handoff still needs recovery. */
  recoveryContinuationPending?: boolean;
  durationMs?: number;
}

/**
 * A re-review of a lineage that has a validated result and a recorded reviewed head runs WARM;
 * otherwise the review is a first pass in its own mode (ADR-063 Amendment 5).
 */
export function reReviewMode(
  result: Pick<ReviewResult, 'reviewId' | 'reviewSnapshot' | 'issues' | 'mode'>,
  firstPassMode?: ReviewMode | null,
): ReviewMode | undefined {
  return reReviewContinuation(result) ? 'warm' : (result.mode ?? firstPassMode ?? undefined);
}

/** The fix checklist exists, but the retained worker did not accept its prompt. */
export class ReviewFixDeliveryError extends Error {
  override name = 'ReviewFixDeliveryError';
}

/** The worker's runner is out of quota, so a relaunched session would hit the same limit. */
export class RunnerOutOfQuotaError extends ReviewFixDeliveryError {
  override name = 'RunnerOutOfQuotaError';
}

function resolveWorkerModel(
  run: Pick<NonNullable<ReturnType<typeof getRun>>, 'metrics'> | null | undefined,
  runner: string,
  fallback: string,
): string {
  return run?.metrics.model?.trim() || runnerDefaultModel(runner) || fallback;
}

export interface ReviewOptions {
  reviewRunner?: string | null;
  model?: string | null;
  effort?: string | null;
  maxRetries?: number | null;
  validationDepth?: ReviewValidationDepth | null;
  artifactScope?: string | null;
  publicationReview?: boolean | null;
  mode?: ReviewMode | null;
  reviewId?: string | null;
  /** Completed generations of this same lineage, retained as provenance on recheck. */
  priorAttempts?: ReviewAttempt[];
  /** Continue an operator-approved fix loop from findings already produced by this run. */
  resumeFromResult?: ReviewResult;
  /** An automatic re-review of `reviewId`: an unavailable session falls back to its delta. */
  rereview?: ReReviewContinuation;
  /** Send back: the first resumed fix pass is already charged by a persisted reservation. */
  reservedFixPass?: ReservedFixPass;
}

/** One pre-charged worker-fix pass; the loop consumes it without another increment. */
export interface ReservedFixPass {
  /** Frozen Send back scope; a reviewer of this repair proves its worker pass already ran. */
  repairId?: string;
  /** Called once the retained worker accepts the reserved fix turn. */
  onDelivered?: () => void;
}

const DEFAULT_REVIEW_TIMEOUT_MIN = 30;
const REVIEW_FIX_DELIVERY_UNCONFIRMED =
  'Review-fix prompt delivery remained unconfirmed within the launch budget';
const FEEDBACK_TIMEOUT_MS = 30 * 60_000; // 30 min without a fix signal or runner activity
const FEEDBACK_MAX_ACTIVE_MS = 2 * 60 * 60_000; // bound continuously progressing fix passes

type BroadcastFn = (event: string, payload: unknown) => void;

export function shouldSkipForDisabledReviewConfig(
  config: { enabled: boolean },
  options: Pick<ReviewOptions, 'publicationReview'> & { evalJudge?: boolean } = {},
  run?: Pick<Run, 'flowType' | 'mode' | 'devInteractiveProfile'>,
): boolean {
  // Reviewed interactive dev is an operator opt-in; enabled controls automatic review.
  const explicitlyReviewed =
    run && isInteractiveDevRun(run) && run.devInteractiveProfile === 'reviewed';
  return (
    !config.enabled &&
    (options.evalJudge || (options.publicationReview !== true && !explicitlyReviewed))
  );
}

/** Extra-review auto-fix budget. Restart/resume must not raise this past project max_retries. */
export function resolveReviewMaxRetries(opts: {
  publicationReview?: boolean | null;
  configuredMaxRetries?: number;
  requestedMaxRetries?: number | null;
  priorRetryCount?: number;
  resume?: boolean;
  evalJudge?: boolean;
}): number {
  if (opts.evalJudge) return 0;
  const projectCap = Math.max(0, opts.configuredMaxRetries ?? 1);
  const requested = opts.requestedMaxRetries;
  const hasRequested = typeof requested === 'number' && Number.isFinite(requested);
  const base = opts.publicationReview
    ? Math.max(0, hasRequested ? Math.min(projectCap, requested) : projectCap)
    : Math.max(0, Math.min(5, hasRequested ? requested : projectCap));
  if (!opts.resume || opts.publicationReview) return base;
  return Math.max((opts.priorRetryCount ?? 0) + 1, base);
}

/** A replay continues the last validated round, never the project's first-pass default. */
export function reviewSessionForReplay(
  run: Run,
  selection?: ReviewSelection,
  lineageId?: string,
): WarmReviewerSession | undefined {
  const context = [...(run.agentContexts ?? [])]
    .reverse()
    .find(
      (candidate) =>
        candidate.role === 'review' &&
        (!lineageId || candidate.reviewId === lineageId) &&
        (!selection ||
          (candidate.runner === selection.runner &&
            (!selection.model || candidate.model === selection.model))) &&
        (candidate.reviewResultValidatedAt || candidate.status === 'complete'),
    );
  if (!context) return undefined;
  if (!context.reviewId || !context.taskFile || !context.runner)
    throw new WarmReviewRefusal('missing-session', 'the prior review round has no lineage binding');
  const session = persistedWarmReviewerSession(
    {
      runId: run.id,
      reviewId: context.reviewId,
      project: run.project,
      familyId: warmLineageScope(run),
      ownerPrincipalId: context.nativeSession?.ownerPrincipalId ?? run.createdByPrincipalId ?? null,
      ownerPrincipalGeneration: run.createdByPrincipalGeneration ?? 0,
      transport: context.nativeSession ? 'native' : 'tmux',
      taskDir: path.posix.dirname(context.taskFile),
      artifactScope: context.artifactScope ?? null,
      runner: context.runner,
      model: context.model ?? '',
      effort: context.effort ?? null,
    },
    run,
  );
  if (!session)
    throw new WarmReviewRefusal(
      'session-unavailable',
      'the prior review round cannot be continued',
    );
  return session;
}

/** A replay's recorded row takes precedence over the original dispatch plan. */
export function pipelineReviewSelection(run: Run): ReviewSelection | undefined {
  const stored = run.steps.find((step) => step.name === PipelineSteps.REVIEW)?.inputs
    ?.reviewSelection;
  if (stored) return parseReviewSelection(stored);
  const gate = run.engineState?.publishGate;
  return !gate?.reviewSequenceRequestedAt && gate?.reviewPolicy?.requestedBy !== 'human-gate'
    ? gate?.reviewSequence?.[0]
    : undefined;
}

export function resolveReviewRunnerModel(
  config: { runner?: string; model?: string },
  options: Pick<ReviewOptions, 'reviewRunner' | 'model'> = {},
): { reviewRunner: string; model: string } {
  const reviewRunner = normalizeRunner(
    options.reviewRunner?.trim() || config.runner?.trim() || 'codex',
  );
  // Project models belong to the explicitly configured runner. An unqualified
  // model must never leak into the default reviewer or an operator override.
  const configuredModel =
    config.runner?.trim() && normalizeRunner(config.runner) === reviewRunner
      ? config.model?.trim()
      : undefined;
  const model =
    options.model?.trim() || configuredModel || runnerDefaultModel(reviewRunner) || 'unknown';
  if (!runnerSupportsModel(reviewRunner, model))
    throw new Error(
      `Review runner '${reviewRunner}' does not support model '${model}'. Set review.runner and a compatible review.model, or select a compatible review override.`,
    );
  return { reviewRunner, model };
}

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
    const { reconcileUnconfirmedReviewStops } = await import('./reconcile-unconfirmed-stops.js');
    await reconcileUnconfirmedReviewStops(runId);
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
        const { stopSettledReviewer } = await import('./native-review-agent.js');
        await stopSettledReviewer(runId, cached.contextId);
      }
      return cached.result;
    }
    const completed = await executeOwnedReview(runId, slotId, options);
    if (run.engineState?.evalExperiment)
      await withNativeReviewMutation(() => recordEvalJudgeResult(getRun(runId) ?? run, completed));
    return completed;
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

function effortRecordedByReview(
  result: { session?: { effort?: string | null } | null },
  requested: string | null,
): string | null {
  return result.session && 'effort' in result.session ? (result.session.effort ?? null) : requested;
}

async function executeOwnedReview(
  runId: string,
  slotId: string,
  options: ReviewOptions,
): Promise<ReviewResult> {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  const evalJudge = Boolean(run.engineState?.evalExperiment);
  if (evalJudge) {
    if (options.resumeFromResult || options.reservedFixPass)
      throw new Error('Eval first-output judging has no worker-fix continuation');
    const { readFrozenEvalFirstOutputPackage } = await import('../evals/package-store.js');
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
    return { skipped: true, reason: 'disabled-for-project', retryCount: 0 };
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
  });
  // Callers own the review contract: base review records its depth on the step,
  // publication reviews carry theirs on the plan. There is no implicit live default.
  const validationDepth = options.validationDepth ?? options.resumeFromResult?.validationDepth;
  if (!validationDepth)
    throw new Error(`Review for run ${runId} requires an explicit validation depth`);
  const artifactScope = evalJudge ? 'eval-first-output' : (options.artifactScope ?? null);
  const mode = evalJudge
    ? 'cold'
    : resolveReviewMode({ explicitMode: options.mode, defaultMode: config.mode });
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
    : (options.reviewId ??
      (mode === 'warm'
        ? primaryContext?.reviewLineages[0]?.reviewId
        : `pipeline-review-${run.id}`));
  const reviewTimeoutMs = (config.review_timeout_min ?? DEFAULT_REVIEW_TIMEOUT_MIN) * 60_000;
  const start = Date.now();
  let hasReusableReviewResult =
    options.resumeFromResult?.verdict === 'pass' || options.resumeFromResult?.verdict === 'issues';

  // Resolve task dir on the worker repo
  const taskDir = await resolveWorkerTaskDir(vars, run.project, run.taskFile);
  if (!taskDir) {
    debugReviewLog(`[review] run ${runId.slice(0, 8)} — no task dir found`);
    return { skipped: true, reason: 'no-task-dir', retryCount: 0 };
  }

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
  let reviewError: unknown;
  try {
    const recoveredFixResult = refunded
      ? null
      : await recoverReviewFixPass({
          vars,
          taskDir,
          slotId,
          runId,
          start,
          reviewRunner,
          model,
          effort: effort,
          workerRunner,
          maxRetries,
          reviewTimeoutMs,
          validationDepth,
          artifactScope,
          mode,
          reviewId,
          findingsArtifactScope: artifactScope,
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
        runner: reviewRunner,
        model,
        effort: effort,
      };
    }

    if (options.resumeFromResult && !refunded) {
      if (
        options.resumeFromResult.verdict !== 'issues' ||
        !options.resumeFromResult.issues?.length
      ) {
        return {
          ...options.resumeFromResult,
          runner: reviewRunner,
          model,
          effort: effort,
        };
      }
      const priorAttempts = options.resumeFromResult.attempts ?? [];
      const priorRetryCount = options.resumeFromResult.retryCount;
      const previousAttempt = options.resumeFromResult.attempts?.at(-1);
      const initialReviewResult: ReviewAgentResult = {
        reviewId: options.resumeFromResult.reviewId ?? reviewId ?? undefined,
        mode: options.resumeFromResult.mode,
        session: options.resumeFromResult.session,
        reviewerSessionId: options.resumeFromResult.reviewerSessionId,
        verdict: 'issues',
        issues: options.resumeFromResult.issues ?? [],
        validationDepth: options.resumeFromResult.validationDepth,
        usage: options.resumeFromResult.usage,
        checklistTiming: previousAttempt?.checklistTiming,
        reviewSnapshot: options.resumeFromResult.reviewSnapshot,
        fixDelta: options.resumeFromResult.fixDelta,
        artifactPaths: previousAttempt?.artifactPaths,
        taskProgressArtifactPath: options.resumeFromResult.taskProgressArtifactPath,
        timeline: options.resumeFromResult.timeline,
        startedAt: previousAttempt?.startedAt,
        completedAt: previousAttempt?.completedAt,
      };
      const retryResult = await runReviewRetryLoop({
        vars,
        taskDir,
        slotId,
        runId,
        start,
        workerRunner,
        reviewRunner,
        model,
        effort: effort,
        // Pipeline review: Continue Fixing authorizes one more pass even
        // when project max_retries is 0. Extra-review stays on the project cap
        // so restart cannot keep raising priorRetryCount+1 forever.
        maxRetries: resolveReviewMaxRetries({
          publicationReview: options.publicationReview,
          configuredMaxRetries: config.max_retries,
          requestedMaxRetries: maxRetries,
          priorRetryCount,
          resume: true,
        }),
        reviewTimeoutMs,
        reviewResult: initialReviewResult,
        retryCount: priorRetryCount,
        priorAttempts,
        feedbackAlreadySent: options.resumeFromResult.feedbackSent,
        validationDepth,
        artifactScope,
        mode,
        ...(options.reservedFixPass ? { reservedFixPass: options.reservedFixPass } : {}),
        // Recorded findings resume only for Continue Fixing, Send back or sent feedback.
        operatorRequested: true,
      });
      return {
        ...retryResult,
        usage: retryResult.attempts?.at(-1)?.usage ?? retryResult.usage,
        runner: reviewRunner,
        model,
        effort: effort,
      };
    }

    // First review pass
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

    if (result.incomplete) {
      console.warn(
        `[review] run ${runId.slice(0, 8)} — INCOMPLETE: agent exited without writing feedback`,
      );
      const attempts = [...priorAttempts, reviewAttemptFromResult(result, firstLoopNumber)];
      return {
        skipped: true,
        reason: 'no-feedback-file',
        runner: reviewRunner,
        model,
        effort: effortRecordedByReview(result, effort),
        retryCount: firstRetryCount,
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

    // A pass or issues verdict is a valid review generation. Keep that
    // reviewer claim for an explicit continuation even if worker-fix delivery
    // later fails; launch/timeout/invalid-artifact failures never set this.
    hasReusableReviewResult = true;

    if (result.verdict === 'pass' || evalJudge) {
      debugReviewLog(
        `[review] run ${runId.slice(0, 8)} — ${result.verdict.toUpperCase()} (${Date.now() - start}ms)`,
      );
      return {
        verdict: result.verdict,
        issues: evalJudge ? result.issues : [],
        validationDepth,
        usage: result.usage,
        mode: result.mode,
        reviewId: result.reviewId,
        session: result.session,
        reviewerSessionId: result.reviewerSessionId,
        reviewSnapshot: result.reviewSnapshot,
        attempts: [...priorAttempts, reviewAttemptFromResult(result, firstLoopNumber)],
        timeline: result.timeline,
        runner: reviewRunner,
        model,
        effort: effortRecordedByReview(result, effort),
        retryCount: firstRetryCount,
        ...(evalJudge ? { maxRetries: 0 } : {}),
        durationMs: Date.now() - start,
      };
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
      effort: effort,
      maxRetries,
      reviewTimeoutMs,
      reviewResult: result,
      priorAttempts: [...priorAttempts, reviewAttemptFromResult(result, firstLoopNumber)],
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
        reviewRunner,
        reviewId ?? undefined,
        preserveUntouchedRetained ? { busyOnly: true } : undefined,
      );
    }
  }
}

interface FixDeliveryAcceptance {
  signalBaseline: string;
  turnToken?: string;
}

type FixPromptDeliveryResult =
  | { status: 'delivered'; turnToken?: string }
  | { status: 'deferred' | 'relaunch-required' | 'unsupported' | 'blocked'; reason?: string };

// Dep surface for runReviewRetryLoop. Real production wiring lives in
// defaultReviewRetryDeps below; tests pass a struct of mocks to exercise the
// retry boundary without standing up tmux/worker infrastructure.
export interface ReviewRetryDeps {
  isWorkerAlive: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    runner: string,
    runId?: string,
  ) => Promise<boolean>;
  relaunchWorkerForFix: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    runner: string,
    model: string,
    runId: string,
  ) => Promise<boolean>;
  resumeFixPromptDelivery: typeof resumeReviewFixPromptDelivery;
  sendFeedbackToWorker: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    issues: ReviewIssue[],
    taskDir: string,
    runId: string,
    fixBaseSha: string | null,
    findingsArtifactScope?: string | null,
  ) => Promise<FixDeliveryAcceptance>;
  startProgressWatcher: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    filePath: string,
    runId: string,
    label?: string,
  ) => { stop(): void | Promise<void> };
  waitForWorkerSignal: typeof waitForWorkerSignal;
  // Loop never reads the return values — narrow to Promise<void> so test mocks don't have to
  // synthesize the production AgentContext shape just to satisfy the type checker.
  markAgentContextStatus: (...args: Parameters<typeof markAgentContextStatus>) => Promise<void>;
  unwatchContext: (slotId: string, role: 'review-fix') => Promise<void>;
  runReviewAgent: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    runner: string,
    model: string,
    taskDir: string,
    slotId: string,
    runId: string,
    reviewTimeoutMs: number,
    loopNumber: number,
    validationDepth: ReviewValidationDepth,
    artifactScope?: string | null,
    mode?: ReviewMode,

    effort?: string | null,
    reviewId?: string | null,
    rereview?: ReReviewContinuation | null,
  ) => Promise<ReviewAgentResult>;
  captureFixDelta: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    taskDir: string,
    loopNumber: number,
    fixBaseSha: string | null,
    artifactScope?: string | null,
  ) => ReturnType<typeof captureFixDeltaSnapshot>;
  captureHeadSha: (vars: Awaited<ReturnType<typeof loadSlotVars>>) => Promise<string | null>;
  captureFixedSnapshot: typeof captureCurrentReviewSnapshot;
  readFixedInputs: typeof readReviewedInputs;
  noteFixedInputs: typeof noteReviewInputsAtLaunch;
  /** Optional: worker context-window usage (%) read before each fix delivery. */
  getWorkerContextPct?: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    runner: string,
    runId: string,
  ) => Promise<number | null>;
  restoreWorkerChecklistTargetFromSlot: (
    vars: Awaited<ReturnType<typeof loadSlotVars>>,
    taskDir: string,
    terminal?: { flowType: string; mode?: string | null },
  ) => Promise<void>;
  setProgressDetail?: (runId: string, detail: string) => void;
  setRunStatus?: (runId: string, status: RunStatus) => void;
  fixTurnIsActive?: typeof reviewFixTurnIsActive;
  fixHasActivity?: typeof reviewFixHasActivity;
  getRun: typeof getRun;
}

function setReviewProgressDetail(runId: string, detail: string): void {
  const run = getRun(runId);
  if (!run) return;
  const step = run.steps.find(
    (candidate) => candidate.name === PipelineSteps.HUMAN_GATE && candidate.status === 'running',
  )
    ? PipelineSteps.HUMAN_GATE
    : PipelineSteps.REVIEW;
  updateRunStep(runId, step, { detail });
}

export async function reviewFixTurnIsActive(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  workerRunner: string,
  expectedTurnToken: string,
): Promise<boolean> {
  const run = getRun(runId);
  const fixContext = run ? selectAgentContext(run, { role: 'review-fix' }) : null;
  if (run?.transport === 'native') return nativeFixTurnIsActive(runId, expectedTurnToken);
  if (fixContext?.status !== 'working') return false;
  const target = fixContext?.target?.target;
  if (!target) return false;
  const runner = fixContext.runner ?? workerRunner;
  // The worker's own later turns count only while this is still the current delivery: a newer
  // delivery moves the boundary and replaces this acceptance.
  const accepted = fixContext.promptAcceptance;
  const followContinuations =
    accepted?.turnToken === expectedTurnToken &&
    accepted.deliveryStartedAt === fixContext.promptDeliveryStartedAt;
  return runnerTurnLeaseIsActive(vars, target, runner, expectedTurnToken, followContinuations);
}

/** Activity postpones an inactivity failure; it does not acknowledge delivery of the fix. */
export async function reviewFixHasActivity(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  workerRunner: string,
  expectedTurnToken?: string,
): Promise<boolean> {
  const run = getRun(runId);
  const context = run && selectAgentContext(run, { role: 'review-fix' });
  if (!run || !context || !['working', 'launching', 'waiting'].includes(context.status))
    return false;
  if (run.transport === 'native') {
    const command = expectedTurnToken ?? context.nativeCommandId;
    return command ? nativeFixTurnIsActive(runId, command) : false;
  }
  const target = context.target?.target;
  return target
    ? runnerTurnIsActive(
        vars,
        target,
        context.runner ?? workerRunner,
        undefined,
        undefined,
        (state) => {
          if (reportRunnerProgressWarning(runId, 'review', state)) broadcastReviewRun(runId);
        },
      )
    : false;
}

// Module-level constant — wiring is fixed at module load. Tests pass their own deps struct
// instead of reassigning here. Function declarations referenced inside the literal are
// hoisted, so the const initializer captures live function refs even though they appear
// later in the file.
const PRODUCTION_DEPS: ReviewRetryDeps = {
  isWorkerAlive,
  relaunchWorkerForFix,
  resumeFixPromptDelivery: resumeReviewFixPromptDelivery,
  sendFeedbackToWorker,
  startProgressWatcher: (vars, file, runId, label) =>
    startProgressWatcher(vars, file, runId, label, {
      isCurrent: captureNativeReviewOperationCheck(),
    }),
  waitForWorkerSignal,
  markAgentContextStatus: (...args) =>
    withNativeReviewMutation(() => markAgentContextStatus(...args)),
  unwatchContext: (...args) => withNativeReviewMutation(() => unwatchContext(...args)),
  runReviewAgent,
  captureFixDelta: (...args) => withNativeReviewMutation(() => captureFixDeltaSnapshot(...args)),
  captureHeadSha: captureCurrentHeadSha,
  captureFixedSnapshot: captureCurrentReviewSnapshot,
  readFixedInputs: readReviewedInputs,
  noteFixedInputs: noteReviewInputsAtLaunch,
  getWorkerContextPct: readWorkerContextPct,
  restoreWorkerChecklistTargetFromSlot,
  setProgressDetail: setReviewProgressDetail,
  setRunStatus: (runId, status) => {
    updateRun(runId, { status });
  },
  fixTurnIsActive: reviewFixTurnIsActive,
  fixHasActivity: reviewFixHasActivity,
  getRun,
};

export function resolveRecoveredFixBaseSha(
  run: Pick<Run, 'engineState'> | null | undefined,
  context: Pick<AgentContext, 'artifactScope' | 'deliveryBaselineRef'>,
  findingsArtifactScope?: string | null,
): string | null {
  const persisted = context.deliveryBaselineRef?.trim();
  if (persisted) return persisted;

  const artifactScope = context.artifactScope?.trim() || findingsArtifactScope?.trim();
  if (!artifactScope) return null;
  const owner = run?.engineState?.publishGate?.reviews?.find(
    (review) => review.id === artifactScope,
  );
  return owner?.reviewSnapshot?.headSha?.trim() || owner?.reviewedHeadSha?.trim() || null;
}

/**
 * True only when the delta capture SUCCEEDED and found nothing. An
 * `unavailable` snapshot (missing fix base, git failure, oversized diff, slot
 * exec error) means "unknown", not "empty" — a blocked worker whose delta could
 * not be read may still have changed files, so it must go through the re-review
 * rather than short-circuit as if it had touched nothing.
 */
function fixDeltaIsKnownEmpty(snapshot: ReviewFixDeltaSnapshot): boolean {
  if (snapshot.source !== 'local-git' || !snapshot.diffStat) return false;
  return snapshot.diffStat.files === 0 && (snapshot.untrackedFiles?.length ?? 0) === 0;
}

function stopReviewFixAtGate(
  result: ReviewAgentResult,
  attempts: ReviewAttempt[],
  fixDelta: Awaited<ReturnType<ReviewRetryDeps['captureFixDelta']>>,
  reason: string,
  retryCount: number,
  maxRetries: number,
  start: number,
): ReviewResult {
  const retainedAttempts = attempts.map((attempt, index) =>
    index === attempts.length - 1
      ? {
          ...attempt,
          reason,
          fixDelta: fixDelta.snapshot,
          artifactPaths: [
            ...new Set([...(attempt.artifactPaths ?? []), ...fixDelta.artifactPaths]),
          ],
        }
      : attempt,
  );
  return {
    ...result,
    reason,
    fixDelta: fixDelta.snapshot,
    attempts: retainedAttempts,
    timeline: retainedAttempts.flatMap((attempt) => attempt.timeline ?? []),
    retryCount,
    maxRetries,
    feedbackSent: true,
    recoveryContinuationPending: false,
    durationMs: Date.now() - start,
  };
}

async function completeReviewFix(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  signal: WorkerSignal,
  result: ReviewAgentResult,
  attempts: ReviewAttempt[],
  fixDelta: Awaited<ReturnType<ReviewRetryDeps['captureFixDelta']>>,
  retryCount: number,
  maxRetries: number,
  start: number,
  deps: ReviewRetryDeps,
): Promise<ReviewResult | undefined> {
  if (signal.status !== 'complete' || fixDelta.snapshot.source !== 'local-git') return undefined;
  const delta = fixDelta.snapshot;
  const noSourceChanges = fixDeltaIsKnownEmpty(delta);
  const prior = result.reviewSnapshot;
  // An empty current fix can follow changes made after this review's verdict.
  if (noSourceChanges && prior?.headSha && delta.fixHeadSha && prior.headSha !== delta.fixHeadSha)
    return undefined;
  const run = deps.getRun(runId);
  const before = run?.engineState?.reviewInputsAtLaunch;
  const after = noSourceChanges && run && before ? await deps.readFixedInputs(run) : null;
  const evidenceChanged = !!after && after.fingerprint !== before;
  if (noSourceChanges && delta.fixHeadSha === delta.fixBaseSha && (!before || !after))
    return undefined;
  if (noSourceChanges && delta.fixHeadSha === delta.fixBaseSha && !evidenceChanged) {
    // Approval ignores review text artifacts, but fixes to them need a real re-review.
    // Both review and attempt-bound fix inputs must match, including edits during review.
    const beforeFixInputs = run?.engineState?.reviewFixInputsAtLaunch;
    if (
      !run ||
      !beforeFixInputs ||
      !run.engineState?.reviewFullInputsAtLaunch ||
      after?.fixFingerprint !== run.engineState.reviewFullInputsAtLaunch ||
      beforeFixInputs.attempt !== run?.engineState?.reviewFixAttempt ||
      beforeFixInputs.attempt !==
        selectAgentContext(run, { role: 'review-fix' })?.reviewFixAttempt ||
      after?.fixFingerprint !== beforeFixInputs.fingerprint
    )
      return undefined;
    return stopReviewFixAtGate(
      result,
      attempts,
      fixDelta,
      'Empty review fix; unchanged findings remain open at the gate.',
      retryCount,
      maxRetries,
      start,
    );
  }
  if (
    // An open blocker or major, or a finding without a severity, needs a reviewer's verdict.
    !result.issues.every((issue) => issue.severity === 'minor' || issue.severity === 'nit') ||
    fixDelta.sourceLinesChanged === undefined ||
    fixDelta.sourceLinesChanged > 50 ||
    !prior?.baseSha ||
    prior.headSha !== delta.fixBaseSha ||
    !delta.fixHeadSha ||
    (!noSourceChanges && delta.fixHeadSha === delta.fixBaseSha)
  )
    return undefined;
  const { snapshot } = await deps.captureFixedSnapshot(vars, {
    mode: 'cold',
    baseRef: prior.baseRef ?? undefined,
    committedBaseSha: prior.baseSha,
    committedHeadSha: delta.fixHeadSha,
  });
  if (snapshot.source !== 'local-git' || snapshot.headSha !== delta.fixHeadSha) return undefined;
  assertNativeReviewOperationCurrent();
  await deps.noteFixedInputs(runId);
  const completedAt = delta.capturedAt;
  const loopNumber = (attempts.at(-1)?.loopNumber ?? 0) + 1;
  // This is gateway acceptance of the worker fix, not a provider review or a round admission.
  const acceptedFix: ReviewAttempt = {
    mode: resolveReviewMode({ explicitMode: result.mode }),
    loopNumber,
    verdict: 'pass',
    unresolvedCount: 0,
    issues: [],
    validationDepth: result.validationDepth,
    reviewSnapshot: snapshot,
    completedAt,
    timeline: [
      {
        kind: 'worker-fix',
        loopNumber,
        startedAt: signal.timestamp,
        completedAt,
        verdict: 'pass',
        unresolvedCount: 0,
        artifactPaths: fixDelta.artifactPaths,
      },
    ],
  };
  return stopReviewFixAtGate(
    { ...result, verdict: 'pass', issues: [], reviewSnapshot: snapshot },
    [...attempts, acceptedFix],
    fixDelta,
    'Completed small review fix accepted without another reviewer verdict.',
    retryCount,
    maxRetries,
    start,
  );
}

/**
 * A worker that blocked mid-fix leaves an external blocker on the run even when
 * the re-review of its partial changes passes. `buildPublishGateReviewStatus`
 * and `materializeReviewArtifacts` both derive the published review
 * verdict from the FINAL attempt, so leaving a `pass` attempt here would let the
 * publication gate materialize a qualifying PASS while the run is blocked.
 * Stamp the block onto that attempt so the aggregate verdict stays authoritative.
 * A re-review that found issues keeps them: they are the findings Continue Fixing
 * delivers (ADR-063 Amendment 4), and they already keep the gate from passing.
 */
function blockedReviewAttempt(attempt: ReviewAttempt, reason: string): ReviewAttempt {
  if (attempt.verdict === 'issues' && attempt.unresolvedCount > 0) return { ...attempt, reason };
  return { ...attempt, verdict: 'failed', reason };
}

export async function undeliveredReviewFixResult({
  result,
  reason,
  run,
  attempts,
  retryCount,
  maxRetries,
  start,
  readSnapshot,
}: {
  result: Partial<ReviewResult>;
  reason: string;
  run?: Run;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  start: number;
  readSnapshot?: () => Promise<ReviewDiffSnapshot | undefined>;
}): Promise<ReviewResult> {
  const recorded = run?.steps.find((step) => step.name === PipelineSteps.REVIEW)?.outputs;
  const snapshot = recorded?.reviewSnapshot;
  let reviewSnapshot = result.reviewSnapshot;
  if (
    !reviewSnapshot &&
    (!recorded?.reviewId || !result.reviewId || recorded.reviewId === result.reviewId) &&
    isRecord(snapshot) &&
    typeof snapshot.capturedAt === 'string' &&
    (snapshot.source === 'local-git' ||
      snapshot.source === 'github-pr' ||
      snapshot.source === 'unavailable')
  )
    reviewSnapshot = { ...snapshot, capturedAt: snapshot.capturedAt, source: snapshot.source };
  reviewSnapshot ??= await readSnapshot?.();
  return {
    ...result,
    verdict: 'issues',
    reason: `fix-delivery-unavailable: ${reason}`,
    fixDeliveryFailure: reason,
    reviewSnapshot,
    attempts,
    retryCount,
    maxRetries,
    feedbackSent: false,
    recoveryContinuationPending: true,
    durationMs: Date.now() - start,
  };
}

export async function runReviewRetryLoop({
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
  reviewResult,
  retryCount,
  validationDepth,
  artifactScope = null,
  mode = resolveReviewMode(),
  feedbackAlreadySent = false,
  priorAttempts = [],
  reservedFixPass,
  operatorRequested = false,
  deps = PRODUCTION_DEPS,
}: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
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
}): Promise<ReviewResult> {
  const reviewGeneration = deps.getRun(runId)?.engineState?.generation ?? 0;
  let result = reviewResult;
  let feedbackSent = feedbackAlreadySent;
  const attempts: ReviewAttempt[] =
    priorAttempts.length > 0
      ? [...priorAttempts]
      : [reviewAttemptFromResult(result, retryCount + 1)];

  let roundLimitReason: string | undefined;
  let capReason: string | undefined;
  let reserved = reservedFixPass;
  let operatorPass = operatorRequested;
  while (
    result.verdict === 'issues' &&
    result.issues.length > 0 &&
    (reserved !== undefined || retryCount < maxRetries)
  ) {
    assertNativeReviewOperationCurrent();
    const budgetRun = getRun(runId);
    const budget = budgetRun ? await runReviewRoundBudget(budgetRun) : undefined;
    if (budget?.remaining === 0) {
      roundLimitReason = budget.diagnosis;
      break;
    }
    // The no-verdict cap stops automatic re-reviews, not the pass an operator requested.
    capReason = budgetRun && !operatorPass ? await reviewNoVerdictCapReason(budgetRun) : undefined;
    if (capReason) break;
    operatorPass = false;
    console.log(
      `[review] run ${runId.slice(0, 8)} — ${result.issues.length} issue(s) found (retry ${retryCount + 1}/${maxRetries})`,
    );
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
          // Same as the dead-worker relaunch above: this generation's findings
          // were never delivered, so continuation must not be suppressed.
          feedbackSent: false,
          recoveryContinuationPending: true,
          durationMs: Date.now() - start,
        };
      }
    }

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
    let fixSignalBaseline: string | undefined;
    let fixTurnToken: string | undefined;
    let fixDeliveryDeferred = false;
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
      fixSignalBaseline = delivery.signalBaseline;
      fixTurnToken = delivery.turnToken;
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
            fixSignalBaseline = '';
            fixDeliveryDeferred = delivery.status === 'deferred';
            fixTurnToken = delivery.status === 'delivered' ? delivery.turnToken : undefined;
          } else deliveryError = new Error(`fresh-worker fix delivery ${delivery.status}`);
        }
      }
      if (fixSignalBaseline === undefined) {
        const message =
          deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
        console.warn(
          `[review] run ${runId.slice(0, 8)} — preserving ${result.issues.length} reviewer finding(s) after fix delivery failed: ${message}`,
        );
        return undeliveredReviewFixResult({
          result: { ...result, validationDepth },
          reason: message,
          run: deps.getRun(runId),
          attempts,
          retryCount,
          maxRetries,
          start,
        });
      }
    }
    const fixStartedAt = new Date().toISOString();
    // A reserved pass was charged before delivery; any later pass spends the budget here.
    let acknowledgeReservedDelivery: (() => void) | undefined;
    if (reserved) {
      // Deferred acknowledgement is uncertain until this pass's own fix signal arrives.
      if (fixDeliveryDeferred) acknowledgeReservedDelivery = reserved.onDelivered;
      else reserved.onDelivered?.();
      reserved = undefined;
    } else retryCount += 1;
    feedbackSent = true;
    // A pane reaction or signal baseline cannot establish fix acceptance.
    // Only this delivery's exact structured turn may report fixing.
    const statusGeneration = reviewGeneration;
    const fixActive = Boolean(
      fixTurnToken &&
      (await (deps.fixTurnIsActive ?? reviewFixTurnIsActive)(
        vars,
        runId,
        workerRunner,
        fixTurnToken,
      )),
    );
    if (deps.setRunStatus) {
      if (runSupersededSince(deps.getRun(runId), statusGeneration))
        throw new Error('Review fix was superseded before its state update');
      deps.setRunStatus(runId, fixActive ? 'fixing' : 'reconciling');
    }
    const nextLoopNumber = (attempts.at(-1)?.loopNumber ?? retryCount) + 1;
    deps.setProgressDetail?.(
      runId,
      fixDeliveryDeferred
        ? `Reviewer found ${result.issues.length} issue(s); fix delivery unconfirmed, watching REVIEW-FIX-SIGNAL...`
        : `Reviewer found ${result.issues.length} issue(s); worker applying fixes (${retryCount}/${maxRetries})...`,
    );
    console.log(
      `[review] run ${runId.slice(0, 8)} — ${fixDeliveryDeferred ? 'fix delivery deferred' : 'feedback sent to worker'}, waiting for fix signal`,
    );

    // Watch the fix task for progress
    const fixTaskPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
    const fixWatcher = deps.startProgressWatcher(vars, fixTaskPath, runId, 'Fix');
    let fixSignal;
    let fixCompletedAt = fixStartedAt;
    let workerBlockReason: string | null = null;
    let fixFailure: unknown;
    let deferredWorkerWasActive = false;
    const fixHasActivity = () =>
      (deps.fixHasActivity ?? reviewFixHasActivity)(vars, runId, workerRunner, fixTurnToken);
    try {
      fixSignal = await deps.waitForWorkerSignal(
        vars,
        taskDir,
        fixDeliveryDeferred
          ? (getRunnerDefinition(workerRunner, deps.getRun(runId)?.scripted).feedbackTiming
              ?.launchMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS)
          : (getRunnerDefinition(workerRunner, deps.getRun(runId)?.scripted).feedbackTiming
              ?.inactivityMs ?? FEEDBACK_TIMEOUT_MS),
        fixSignalBaseline,
        fixDeliveryDeferred ? undefined : fixHasActivity,
        undefined,
        undefined,
        getRunnerDefinition(workerRunner, deps.getRun(runId)?.scripted).feedbackTiming?.pollMs,
      );
      assertNativeReviewOperationCurrent();
      if (!fixSignal && fixDeliveryDeferred && (await fixHasActivity())) {
        assertNativeReviewOperationCurrent();
        // A fresh worker may have accepted the prompt without its acknowledgement reaching us.
        // Its activity keeps the normal fix wait alive; only its fix signal confirms delivery.
        deferredWorkerWasActive = true;
        fixSignal = await deps.waitForWorkerSignal(
          vars,
          taskDir,
          getRunnerDefinition(workerRunner, deps.getRun(runId)?.scripted).feedbackTiming
            ?.inactivityMs ?? FEEDBACK_TIMEOUT_MS,
          fixSignalBaseline,
          fixHasActivity,
          undefined,
          undefined,
          getRunnerDefinition(workerRunner, deps.getRun(runId)?.scripted).feedbackTiming?.pollMs,
        );
      }
      fixCompletedAt = new Date().toISOString();
      assertNativeReviewOperationCurrent();
      if (fixSignal) acknowledgeReservedDelivery?.();
      if (!fixSignal) {
        console.warn(`[review] run ${runId.slice(0, 8)} — timeout waiting for worker fix`);
        await deps.markAgentContextStatus(runId, 'review-fix', 'failed');
        await deps.unwatchContext(slotId, 'review-fix');
        if (fixDeliveryDeferred) {
          return undeliveredReviewFixResult({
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
        continue;
      }
      workerBlockReason =
        fixSignal.status === 'blocked'
          ? (fixSignal.reason ?? 'worker blocked during review fix')
          : null;
      if (workerBlockReason) {
        debugReviewLog(
          `[review] run ${runId.slice(0, 8)} — worker blocked during review fix: ${workerBlockReason}`,
        );
      }
      await deps.markAgentContextStatus(
        runId,
        'review-fix',
        fixContextStatusForSignal(fixSignal.status),
        { lastSignalAt: new Date().toISOString() },
      );
      await deps.unwatchContext(slotId, 'review-fix');
      // ADR-039 Amendment 10: the fix session answers the round before nextLoopNumber.
      captureSessionAtEnd({
        runId,
        contextId: 'review-fix',
        vars,
        answersRound: nextLoopNumber - 1,
      });
      const fixDelta = await deps.captureFixDelta(
        vars,
        taskDir,
        nextLoopNumber,
        fixBaseSha,
        artifactScope,
      );
      if (workerBlockReason && fixDeltaIsKnownEmpty(fixDelta.snapshot)) {
        attempts.push({
          mode,
          loopNumber: nextLoopNumber,
          verdict: 'failed',
          unresolvedCount: result.issues.length,
          issues: result.issues,
          validationDepth,
          fixDelta: fixDelta.snapshot,
          artifactPaths: fixDelta.artifactPaths,
          completedAt: fixCompletedAt,
        });
        return {
          verdict: 'blocked',
          reason: workerBlockReason,
          issues: result.issues,
          validationDepth,
          usage: result.usage,
          mode: result.mode,
          reviewId: result.reviewId,
          session: result.session,
          reviewerSessionId: result.reviewerSessionId,
          reviewSnapshot: result.reviewSnapshot,
          fixDelta: fixDelta.snapshot,
          attempts,
          retryCount,
          maxRetries,
          feedbackSent,
          durationMs: Date.now() - start,
        };
      }
      const fixSegment: ReviewLoopTimelineSegment = {
        kind: 'worker-fix',
        loopNumber: nextLoopNumber,
        runner: workerRunner,
        model,
        startedAt: fixStartedAt,
        completedAt: fixCompletedAt,
        durationMs: durationBetween(fixStartedAt, fixCompletedAt),
        verdict: Boolean(workerBlockReason) || fixSignal.status === 'failed' ? 'failed' : 'pass',
        unresolvedCount: workerBlockReason ? result.issues.length : 0,
        artifactPaths: fixDelta.artifactPaths,
      };
      const completedFix = await completeReviewFix(
        vars,
        runId,
        fixSignal,
        result,
        attempts,
        fixDelta,
        retryCount,
        maxRetries,
        start,
        deps,
      );
      if (completedFix) return completedFix;
      const priorResult = result;
      debugReviewLog(`[review] run ${runId.slice(0, 8)} — re-reviewing after worker fix`);
      if (deps.setRunStatus) {
        if (runSupersededSince(deps.getRun(runId), reviewGeneration))
          throw new Error('Review fix was superseded before re-review');
        deps.setRunStatus(runId, 'reviewing');
      }
      deps.setProgressDetail?.(
        runId,
        `${workerBlockReason ? 'Worker made partial fixes before blocking' : 'Worker fix complete'}; running ${reviewRunner} re-review (${nextLoopNumber})...`,
      );
      // ADR-063 Amendment 5: the re-review continues the lineage that raised the findings.
      const rereview = reReviewContinuation(result);
      try {
        result = await deps.runReviewAgent(
          vars,
          reviewRunner,
          model,
          taskDir,
          slotId,
          runId,
          reviewTimeoutMs,
          nextLoopNumber,
          validationDepth,
          artifactScope,
          rereview ? 'warm' : mode,
          effort,
          result.reviewId,
          rereview,
        );
      } catch (error) {
        if (!(error instanceof UncommittedReviewFixError)) throw error;
        return {
          ...priorResult,
          verdict: 'blocked',
          reason: workerBlockReason ?? error.message,
          fixDelta: fixDelta.snapshot,
          attempts,
          retryCount,
          maxRetries,
          feedbackSent: true,
          recoveryContinuationPending: false,
          durationMs: Date.now() - start,
        };
      }
      const retryAttempt: ReviewAttempt = {
        ...reviewAttemptFromResult(
          result,
          nextLoopNumber,
          fixDelta.snapshot,
          fixDelta.artifactPaths,
        ),
        timeline: [fixSegment, ...(result.timeline ?? [])],
      };
      attempts.push(
        workerBlockReason ? blockedReviewAttempt(retryAttempt, workerBlockReason) : retryAttempt,
      );
      debugReviewLog(`[review] run ${runId.slice(0, 8)} — retry verdict: ${result.verdict}`);
      if (workerBlockReason) {
        const reviewed = result.incomplete ? priorResult : result;
        const pending =
          !result.incomplete && result.verdict === 'issues' && result.issues.length > 0;
        return {
          verdict: 'blocked',
          reason: workerBlockReason,
          issues: reviewed.issues,
          validationDepth,
          usage: reviewed.usage,
          reviewId: reviewed.reviewId,
          mode: reviewed.mode,
          session: reviewed.session,
          reviewerSessionId: reviewed.reviewerSessionId,
          reviewSnapshot: reviewed.reviewSnapshot,
          fixDelta: fixDelta.snapshot,
          attempts,
          timeline: attempts.flatMap((attempt) => attempt.timeline ?? []),
          retryCount,
          maxRetries,
          feedbackSent: !pending,
          recoveryContinuationPending: pending,
          durationMs: Date.now() - start,
        };
      }
    } catch (error) {
      fixFailure = error;
      throw error;
    } finally {
      const parentRun = deps.getRun(runId);
      await finishReviewCleanup(fixFailure, [
        () => fixWatcher.stop(),
        async () => {
          if (!nativeReviewOperationIsCurrent()) return;
          await withNativeReviewMutation(() =>
            deps.restoreWorkerChecklistTargetFromSlot(
              vars,
              taskDir,
              parentRun
                ? { flowType: parentRun.flowType, mode: parentRun.mode ?? undefined }
                : undefined,
            ),
          );
        },
      ]);
    }
  }

  if (result.incomplete) {
    // A re-review after a fix pass exited without writing feedback. Its verdict
    // is a placeholder 'pass' from readReviewFeedback — returning it would
    // silently clear the previous reviewer's unresolved issues. Surface as
    // skipped (like the initial-review incomplete path) so the gate re-presents.
    console.warn(
      `[review] run ${runId.slice(0, 8)} — INCOMPLETE: re-review exited without writing feedback`,
    );
    return {
      skipped: true,
      reason: 'no-feedback-file',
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

// ─── Review Agent ───

async function readReviewFixIssues(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
): Promise<ReviewIssue[] | null> {
  const checklistPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  const result = await execOnSlot(
    vars,
    `if [ -f ${shellQuote(checklistPath)} ]; then cat ${shellQuote(checklistPath)}; else exit 44; fi`,
  );
  if (result.exitCode === 44) return null;
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to read review fix findings: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
  const content = result.stdout.trim();
  return parseReviewIssueBullets(content);
}

async function readOptionalReviewFixSignal(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  signalPath: string,
): Promise<string | null> {
  const result = await execOnSlot(
    vars,
    `if [ -f ${shellQuote(signalPath)} ]; then cat ${shellQuote(signalPath)}; else exit 44; fi`,
  );
  if (result.exitCode === 44) return null;
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to read review fix signal: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
  return result.stdout.trim();
}

export function canRecoverReviewFixPass(
  fixContext:
    | Pick<AgentContext, 'role' | 'status' | 'taskFile' | 'signalFile' | 'artifactScope'>
    | null
    | undefined,
  taskDir: string,
  findingsArtifactScope?: string | null,
  allowFailed = false,
): boolean {
  // A pass its worker blocked belongs only to its own findings generation: never to a
  // publication review or a Send back, and never through the legacy null-scope match.
  const matchesFindingsGeneration =
    fixContext?.status === 'blocked' || fixContext?.status === 'failed'
      ? (fixContext.artifactScope ?? null) === (findingsArtifactScope ?? null)
      : !findingsArtifactScope ||
        !fixContext?.artifactScope ||
        fixContext.artifactScope === findingsArtifactScope;
  return (
    fixContext?.role === 'review-fix' &&
    // A worker that blocked mid-fix can reopen its attempt and finish (TAT-4006 7721a02b).
    (fixContext.status === 'working' ||
      fixContext.status === 'blocked' ||
      (allowFailed && fixContext.status === 'failed')) &&
    fixContext.taskFile === taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist) &&
    fixContext.signalFile === taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal) &&
    matchesFindingsGeneration
  );
}

type FixPromptRecoveryContext = Pick<
  AgentContext,
  | 'id'
  | 'runner'
  | 'model'
  | 'taskFile'
  | 'signalFile'
  | 'target'
  | 'attemptStartedAt'
  | 'promptDeliveryStartedAt'
  | 'promptAcceptance'
  | 'startedAt'
  | 'deliveryBaselineRef'
>;

interface FixPromptRecoveryDeps {
  getRun: typeof getRun;
  prepareCapabilities?: (runId: string) => Promise<void>;
  resolvePrompt: typeof resolveWorkerDispatchPrompt;
  resolveRuntimeDir: typeof resolveProjectRuntimeDir;
  readLaunchAck: typeof readLaunchAckSignalSnapshot;
  syncChecklistTarget: typeof syncChecklistTargetForRole;
  ensureTarget: typeof ensureTmuxTargetReadyForRelaunch;
  targetHostsRunner?: typeof paneHostsRunnerProcess;
  persistTarget: (
    runId: string,
    run: Pick<NonNullable<ReturnType<typeof getRun>>, 'flowType' | 'agentContexts'>,
    target: AgentContext['target'],
  ) => Promise<void>;
  deliver: typeof deliverPromptToLiveRunner;
  recordDeliveryBoundary?: (
    runId: string,
    context: FixPromptRecoveryContext,
    startedAt: string | undefined,
    generation: number,
  ) => Promise<void>;
  rememberAcceptedTurn?: typeof rememberReviewFixTurn;
}

export async function recordReviewFixDeliveryBoundary(
  runId: string,
  expected: FixPromptRecoveryContext,
  startedAt: string | undefined,
  generation: number,
): Promise<void> {
  const context = await upsertAgentContext(
    runId,
    'review-fix',
    { id: expected.id },
    {
      guard: async () => !runSupersededSince(getRun(runId), generation),
      resolvePatch: (current) =>
        current &&
        current.attemptStartedAt === expected.attemptStartedAt &&
        current.taskFile === expected.taskFile &&
        current.signalFile === expected.signalFile
          ? { promptDeliveryStartedAt: startedAt, promptAcceptance: undefined }
          : null,
      mirrorIf: (slot) => slot.current_run_id === runId,
    },
  );
  if (!context) throw new Error('Review fix attempt changed before delivery');
  const latest = getRun(runId);
  if (!latest || runSupersededSince(latest, generation))
    throw new Error('Review fix attempt changed before delivery');
  await persistRunNow(latest, 'review-fix prompt delivery boundary');
  if (runSupersededSince(getRun(runId), generation))
    throw new Error('Review fix attempt changed before delivery');
}

const FIX_PROMPT_RECOVERY_DEPS: FixPromptRecoveryDeps = {
  getRun,
  prepareCapabilities: prepareRetainedRunCapabilities,
  resolvePrompt: resolveWorkerDispatchPrompt,
  resolveRuntimeDir: resolveProjectRuntimeDir,
  readLaunchAck: readLaunchAckSignalSnapshot,
  syncChecklistTarget: syncChecklistTargetForRole,
  ensureTarget: ensureTmuxTargetReadyForRelaunch,
  targetHostsRunner: paneHostsRunnerProcess,
  persistTarget: async (runId, run, target) => {
    await upsertAgentContext(runId, 'review-fix', { target });
    const workerRole = primaryRoleForFlow(run.flowType);
    if (run.agentContexts?.some((candidate) => candidate.role === workerRole)) {
      await upsertAgentContext(runId, workerRole, { target });
    }
  },
  deliver: deliverPromptToLiveRunner,
  recordDeliveryBoundary: recordReviewFixDeliveryBoundary,
  rememberAcceptedTurn: rememberReviewFixTurn,
};

function reviewFixProgressContract(taskDir: string, taskFile: string): string {
  const mark = checklistMarkerCommand(taskDir, REVIEW_FIX_CHECKLIST_TARGET);
  return (
    `Follow ${taskFile} top-to-bottom. After EVERY checklist step run ${mark} N ` +
    `(bootstrap with ${mark} start). ` +
    `Skipping ${mark} leaves the fix timeout blind to real progress. ` +
    `On success finish with ${mark} complete --mark-last; when applicable use ` +
    `${mark} no-change --reason \"…\" or ${mark} blocked --reason \"…\" instead.`
  );
}

// The delivery identity leads the prompt: a runner's prompt receipt digests only its start, so
// every fix of the same REVIEW-FIX.md would otherwise share one receipt across rounds.
function reviewFixPrompt(basePrompt: string, taskDir: string, taskFile: string, delivery: string) {
  return `Farmslot fix delivery ${delivery}.\n\n${basePrompt}\n\n${reviewFixProgressContract(taskDir, taskFile)}`;
}

/**
 * Re-submit an already-materialized fix task after restart without rewriting the
 * task or clearing its signal. The retained-session delivery layer owns runner
 * differences and exact prompt acknowledgement; this function only supplies
 * the persisted run/context facts.
 */
export async function resumeReviewFixPromptDelivery(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  context: FixPromptRecoveryContext,
  deps: FixPromptRecoveryDeps = FIX_PROMPT_RECOVERY_DEPS,
  options: {
    priorPromptSendAttempted?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<FixPromptDeliveryResult> {
  assertNativeReviewOperationCurrent();
  if (!deps.getRun(runId)) return { status: 'unsupported' };
  await deps.prepareCapabilities?.(runId);
  assertNativeReviewOperationCurrent();
  if (deps.getRun(runId)?.transport === 'native') {
    if (context.taskFile)
      await withNativeReviewMutation(() =>
        deps.syncChecklistTarget(vars, path.posix.dirname(context.taskFile!), 'review-fix', {
          ciBaseRef: context.deliveryBaselineRef,
        }),
      );
    return deliverNativeFix(runId, context.id);
  }
  const storedTarget = context.target?.target;
  const session = context.target?.session;
  const taskFile = context.taskFile;
  const runner = normalizeRunner(context.runner);
  const priorPromptSendAttempted =
    options.priorPromptSendAttempted ?? Boolean(context.promptDeliveryStartedAt);
  // A runner that cannot take a prompt can still hold a recorded one.
  const interactive = runnerSupportsInteractivePrompt(runner, deps.getRun(runId)?.scripted);
  if (
    !storedTarget ||
    !session ||
    !taskFile ||
    !runner ||
    (!interactive && !priorPromptSendAttempted)
  ) {
    return { status: 'unsupported' };
  }

  const run = deps.getRun(runId);
  if (!run) return { status: 'unsupported' };
  const deliveryGeneration = run.engineState?.generation ?? 0;
  const taskDir = path.posix.dirname(taskFile);
  // A gateway restart can leave the shared mark helper pointed back at TASK.md
  // even though the durable fix context still owns REVIEW-FIX.md. Restore
  // the role target before any recovered prompt is delivered, otherwise a
  // completed worker writes SIGNAL.json while recovery waits forever on the
  // scoped fix signal.
  await deps.syncChecklistTarget(vars, taskDir, 'review-fix', {
    ciBaseRef: context.deliveryBaselineRef,
  });
  const target = await deps.ensureTarget(
    vars,
    session,
    storedTarget,
    context.target?.window,
    run.flowType,
  );
  const targetSeparator = target.indexOf(':');
  const targetWindow =
    targetSeparator === -1 ? null : target.slice(targetSeparator + 1).split('.', 1)[0] || null;
  // Only a moved target is rewritten: the stored one keeps the pane id that later proves exit.
  if (target !== storedTarget)
    await deps.persistTarget(runId, run, {
      session,
      window: targetWindow,
      pane: null,
      target,
    });
  const targetHostsRunner = deps.targetHostsRunner
    ? await deps.targetHostsRunner(vars, target, runner, undefined, true)
    : true;
  const attemptStartedAt = context.attemptStartedAt?.trim();
  if (!attemptStartedAt) return { status: 'deferred' };
  const basePrompt = await deps.resolvePrompt(run.project, { taskFile, taskDir });
  const primaryContext = selectAgentContext(run, { role: 'primary' });
  const signalRelPath =
    context.signalFile ?? taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  const signalPath = `${vars.remoteRepo}/${signalRelPath}`;
  const launchAckBaseline = await deps.readLaunchAck(vars, signalPath);
  const runtimeDir = await deps.resolveRuntimeDir(run.project);
  if (!targetHostsRunner) return { status: interactive ? 'relaunch-required' : 'unsupported' };
  const deliveryStartedAt = priorPromptSendAttempted
    ? context.promptDeliveryStartedAt
    : new Date().toISOString();
  // The worker acknowledged this exact delivery before the restart: adopt it. A busy worker
  // never answers a re-probe, and a recovery that waits without its turn token times out and
  // sends a new fix pass, which resets the worker's checklist and signal mid-task.
  const accepted = context.promptAcceptance;
  if (
    priorPromptSendAttempted &&
    accepted?.turnToken &&
    accepted.runner === runner &&
    accepted.deliveryStartedAt === deliveryStartedAt
  )
    return { status: 'delivered', turnToken: accepted.turnToken };
  // A signal the worker wrote since the recorded send shows it holds this prompt. An older one is
  // an earlier round's or worker's. On the worker's clock, a lagging one only leaves it unconfirmed.
  if (
    priorPromptSendAttempted &&
    signalFromAttempt(launchAckBaseline, Date.parse(deliveryStartedAt ?? ''))
  )
    return { status: 'delivered' };
  if (!interactive) return { status: 'deferred' };
  // The worker's own mark-start rewrites attemptStartedAt; the delivery boundary is the sent text.
  const prompt = reviewFixPrompt(
    basePrompt,
    taskDir,
    taskFile,
    deliveryStartedAt ?? attemptStartedAt,
  );
  const deliveryOptions = {
    vars,
    target,
    runnerId: runner,
    sessionId: primaryContext?.runnerSessionId,
    sessionPath: primaryContext?.runnerSessionPath,
    model: context.model ?? run.metrics.model,
    effort: run.effort,
    prompt,
    promptMarker: REVIEW_FIX_CHECKLIST_TARGET.checklist,
    safetyTier: run.safetyTier,
    runtimeDir,
    taskDir,
    taskFile,
    replacementReadySignalPath: primaryContext?.signalFile,
    replacementReadySignalAttemptId: primaryContext?.signalAttemptId,
    launchAckSignalPath: signalPath,
    launchAckBaseline,
    acceptExistingLaunchAck: false,
    priorPromptSendAttempted,
    onPromptMutationStart: async () => {
      if (!priorPromptSendAttempted && deliveryStartedAt)
        await deps.recordDeliveryBoundary?.(runId, context, deliveryStartedAt, deliveryGeneration);
    },
    onPromptMutationConfirmedUntouched: async () => {
      if (!priorPromptSendAttempted)
        await deps.recordDeliveryBoundary?.(runId, context, undefined, deliveryGeneration);
    },
    timeoutMs: options.timeoutMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS,
    recovery: { runId },
    sendLogPrefix: 'review-fix-recovery',
    forceBusyPoll: true,
  };
  const result = await deps.deliver(deliveryOptions);
  if (result.delivered) {
    if (result.acknowledgement === 'structured' && result.turnToken && deliveryStartedAt)
      await deps.rememberAcceptedTurn?.(
        runId,
        runner,
        result.turnToken,
        deliveryStartedAt,
        deliveryGeneration,
      );
    return {
      status: 'delivered',
      ...(result.turnToken ? { turnToken: result.turnToken } : {}),
    };
  }
  if (priorPromptSendAttempted) return { status: 'deferred' };
  if (
    runnerRetainedSessionHandoff(runner) === 'argv-relaunch' &&
    targetHostsRunner &&
    !result.delivered
  ) {
    return { status: 'deferred' };
  }
  return result.disposition === 'hold' && result.retryable === false
    ? { status: 'relaunch-required' }
    : { status: 'deferred' };
}

export async function reconcileRecoveredFixPromptDelivery(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  context: FixPromptRecoveryContext,
  deps: FixPromptRecoveryDeps = FIX_PROMPT_RECOVERY_DEPS,
  {
    retryIntervalMs = 5_000,
    retryWindowMs = RUNNER_LAUNCH_READY_TIMEOUT_MS,
    readMatchingSignal,
    isActive,
  }: {
    retryIntervalMs?: number;
    retryWindowMs?: number;
    readMatchingSignal?: () => Promise<boolean>;
    isActive?: () => Promise<boolean>;
  } = {},
): Promise<FixPromptDeliveryResult | { status: 'signal-present' }> {
  const deadline = Date.now() + retryWindowMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(retryIntervalMs, deadline - Date.now())),
    );
    assertNativeReviewOperationCurrent();
    if (await readMatchingSignal?.()) return { status: 'signal-present' };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const latestContext =
      deps.getRun(runId)?.agentContexts?.find((candidate) => candidate.id === context.id) ??
      context;
    // Activity is not acceptance: preserve observation without sending another copy.
    if (latestContext.promptDeliveryStartedAt && (await isActive?.()))
      return { status: 'deferred' };
    const delivery = await resumeReviewFixPromptDelivery(vars, runId, latestContext, deps, {
      priorPromptSendAttempted: Boolean(latestContext.promptDeliveryStartedAt),
      timeoutMs: remainingMs,
    });
    if (delivery.status !== 'deferred') return delivery;
  }
  return {
    status: 'blocked',
    reason: REVIEW_FIX_DELIVERY_UNCONFIRMED,
  };
}

/** The worker of a blocked fix pass reopened it and finished a newer attempt. */
export function blockedFixPassReopened(
  fixContext: Pick<AgentContext, 'signalAttemptId'>,
  fixSignal: Pick<WorkerSignal, 'attemptId'> | undefined,
): boolean {
  return Boolean(fixSignal?.attemptId && fixSignal.attemptId !== fixContext.signalAttemptId);
}

/** The operator replayed REVIEW since this send was recorded. */
function operatorReplayedSinceSend(runId: string, contextId: string): boolean {
  const run = getRun(runId);
  const sentAt = run?.agentContexts?.find(
    (context) => context.id === contextId,
  )?.promptDeliveryStartedAt;
  return Boolean(
    sentAt &&
    run?.recoveryAttempts?.some(
      (attempt) =>
        attempt.stepName === PipelineSteps.REVIEW &&
        attempt.triggeredBy === 'operator' &&
        attempt.startedAt >= sentAt,
    ),
  );
}

export function canSettleRecoveredFixContext(
  current: AgentContext | undefined,
  snapshot: AgentContext,
  expectedAttemptId: string | undefined,
  artifactScope?: string | null,
): boolean {
  if (
    !current ||
    current.artifactScope !== artifactScope ||
    current.taskFile !== snapshot.taskFile ||
    current.signalFile !== snapshot.signalFile
  )
    return false;
  if (current.signalAttemptId === expectedAttemptId) return true;
  // Recovery may first observe an already-complete signal, or one from an attempt the worker
  // reopened after a block. Adopt its validated identity only if no newer delivery or
  // watcher binding replaced our snapshot.
  return (
    Boolean(expectedAttemptId) &&
    current.signalAttemptId === snapshot.signalAttemptId &&
    current.attemptStartedAt === snapshot.attemptStartedAt &&
    current.promptDeliveryStartedAt === snapshot.promptDeliveryStartedAt
  );
}

async function recoverReviewFixPass({
  vars,
  taskDir,
  slotId,
  runId,
  start,
  reviewRunner,
  model,
  effort,
  workerRunner,
  maxRetries,
  reviewTimeoutMs,
  validationDepth,
  artifactScope,
  mode = resolveReviewMode(),
  reviewId,
  findingsArtifactScope,
  reservedFixPass,
  setProgressDetail = setReviewProgressDetail,
}: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  taskDir: string;
  slotId: string;
  runId: string;
  start: number;
  reviewRunner: string;
  model: string;
  effort?: string | null;
  workerRunner: string;
  maxRetries: number;
  reviewTimeoutMs: number;
  validationDepth: ReviewValidationDepth;
  artifactScope?: string | null;
  mode?: ReviewMode;
  /** The lineage the review runs; the pipeline review has no gate row to name it yet. */
  reviewId?: string | null;
  findingsArtifactScope?: string | null;
  /** A Send back pass whose persisted charge this recovered fix spends. */
  reservedFixPass?: ReservedFixPass & { retryCount: number };
  setProgressDetail?: (runId: string, detail: string) => void;
}): Promise<ReviewResult | null> {
  assertNativeReviewOperationCurrent();
  // A recovered pass keeps the loop's persisted count; it never rolls a reservation back.
  const recoveredRetryCount = Math.max(1, reservedFixPass?.retryCount ?? 1);
  const run = getRun(runId);
  const recoveryGeneration = run?.engineState?.generation ?? 0;
  const recoverFailed =
    mode === 'warm' &&
    run?.agentContexts?.some(
      (context) => context.role === 'review-fix' && context.status === 'failed',
    ) &&
    reviewSessionForReplay(run, undefined, reviewId ?? undefined)?.reviewId === reviewId;
  const fixContext = run?.agentContexts?.find((ctx) =>
    canRecoverReviewFixPass(ctx, taskDir, findingsArtifactScope, Boolean(recoverFailed)),
  );
  // Never recover from REVIEW-FIX-SIGNAL.json alone. That file is reused by every
  // review loop in the task dir, so a completed prior loop can otherwise masquerade as the
  // fix pass for a new independent review and prevent feedback from reaching the worker.
  if (!fixContext) return null;

  const settleRecoveredFixContext = async (
    status: 'complete' | 'failed' | 'blocked',
    expectedAttemptId: string | undefined,
    patch: Partial<AgentContext> = {},
  ): Promise<boolean> => {
    const updated = await withNativeReviewMutation(() =>
      upsertAgentContext(
        runId,
        'review-fix',
        { id: fixContext.id },
        {
          resolvePatch: (current) =>
            canSettleRecoveredFixContext(
              current,
              fixContext,
              expectedAttemptId,
              findingsArtifactScope,
            )
              ? {
                  id: fixContext.id,
                  status,
                  completedAt: new Date().toISOString(),
                  ...(expectedAttemptId ? { signalAttemptId: expectedAttemptId } : {}),
                  ...patch,
                }
              : null,
        },
      ),
    );
    return updated !== null;
  };

  // A recorded send on a pass still working may be executing: its worker is not undelivered.
  const fixSendMayBeExecuting = () => {
    const current = getRun(runId)?.agentContexts?.find((context) => context.id === fixContext.id);
    return current?.status === 'working' && Boolean(current.promptDeliveryStartedAt);
  };
  let recoveryFailure: unknown;
  try {
    const fixSignalPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
    const matchingFixSignal = (raw: string | null): WorkerSignal | undefined => {
      try {
        const signal = terminalWorkerSignalFromRaw(raw ?? '');
        if (!signal) return undefined;
        return recoveredFixSignalMatches(signal, fixContext) ? signal : undefined;
      } catch (err) {
        console.warn(
          `[review] ignoring invalid recovered review fix signal for ${runId.slice(0, 8)}: ${(err as Error).message}`,
        );
        return undefined;
      }
    };
    const rawSignal = await readOptionalReviewFixSignal(vars, fixSignalPath);
    let fixSignal = matchingFixSignal(rawSignal);
    // A blocked pass is adopted only once its worker reopened and finished a newer attempt.
    // Otherwise recovery declines, as it did before blocked passes were recoverable.
    if (fixContext.status === 'blocked' && !blockedFixPassReopened(fixContext, fixSignal))
      return null;

    // Older contexts can be migrated only after their opaque worker attempt
    // matches. Bind the review generation then; never infer it from clocks.
    if (findingsArtifactScope && !fixContext.artifactScope) {
      if (!fixSignal) return null;
      const rebound = await upsertAgentContext(
        runId,
        'review-fix',
        { id: fixContext.id },
        {
          resolvePatch: (current) =>
            current &&
            current.attemptStartedAt === fixContext.attemptStartedAt &&
            current.signalAttemptId === fixContext.signalAttemptId &&
            !current.artifactScope
              ? { id: fixContext.id, artifactScope: findingsArtifactScope }
              : null,
        },
      );
      if (!rebound) return null;
    }

    const issues = await readReviewFixIssues(vars, taskDir);
    if (issues === null) return null;
    if (issues.length === 0) {
      await upsertAgentContext(
        runId,
        'review-fix',
        { id: fixContext.id },
        {
          resolvePatch: (current) =>
            current &&
            current.artifactScope === findingsArtifactScope &&
            current.attemptStartedAt === fixContext.attemptStartedAt &&
            current.signalAttemptId === fixContext.signalAttemptId
              ? { id: fixContext.id, status: 'failed' }
              : null,
        },
      );
      debugReviewLog(
        `[review] run ${runId.slice(0, 8)} — fix context has no materialized findings; rebuilding from the review result`,
      );
      return null;
    }
    const latestRun = getRun(runId) ?? run;
    const fixBaseSha = resolveRecoveredFixBaseSha(latestRun, fixContext, findingsArtifactScope);
    const ownerReview = latestRun?.engineState?.publishGate?.reviews?.find(
      (review) => review.id === (fixContext.artifactScope ?? findingsArtifactScope),
    );
    const lineage = (ownerReview && reviewLineageId(ownerReview)) ?? reviewId ?? undefined;
    // The fix follows the review that raised its findings: re-review at the next loop.
    const reviewedLoop =
      [...(latestRun?.agentContexts ?? [])]
        .reverse()
        .find(
          (context) =>
            context.role === 'review' &&
            !!lineage &&
            context.reviewId === lineage &&
            typeof context.reviewLoopNumber === 'number',
        )?.reviewLoopNumber ??
      ownerReview?.attempts?.at(-1)?.loopNumber ??
      1;
    const recheckLoop = reviewedLoop + 1;
    // A pipeline review has no gate row: what it reviewed is in the snapshot it persisted.
    const reviewSnapshot =
      ownerReview?.reviewSnapshot ??
      (await readPersistedReviewSnapshot(vars, taskDir, reviewedLoop, findingsArtifactScope))
        ?.snapshot;
    const priorResult: ReviewAgentResult = {
      reviewId: lineage,
      mode: ownerReview?.mode ?? mode,
      session: ownerReview?.session,
      reviewerSessionId: ownerReview?.reviewerSessionId,
      verdict: 'issues',
      issues,
      validationDepth,
      usage: ownerReview?.usage,
      reviewSnapshot,
    };
    debugReviewLog(
      `[review] run ${runId.slice(0, 8)} — recovering review fix pass (${fixSignal ? 'signal-present' : 'waiting'})`,
    );
    setProgressDetail(
      runId,
      `Recovered reviewer findings; worker applying ${issues.length} fix(es)...`,
    );

    let expiredAttemptId: string | undefined;
    if (!fixSignal) {
      // The progress watcher below only observes checkboxes. Restore the signal
      // subscription too, so recovery can bind a new worker attempt before waiting.
      if (run?.transport !== 'native') {
        await watchContext(vars.slotId, fixContext, {
          assertCurrent: async () => assertNativeReviewOperationCurrent(),
        });
      }
      const expectedWorkerModel = resolveWorkerModel(run, workerRunner, model);
      const fixContextMatchesWorker =
        normalizeRunner(fixContext.runner) === normalizeRunner(workerRunner) &&
        (!fixContext.model?.trim() || fixContext.model.trim() === expectedWorkerModel);
      let delivery: FixPromptDeliveryResult = fixContextMatchesWorker
        ? await resumeReviewFixPromptDelivery(vars, runId, fixContext)
        : { status: 'relaunch-required' };
      if (!fixContextMatchesWorker) {
        debugReviewLog(
          `[review] run ${runId.slice(0, 8)} — fix context ${fixContext.runner}/${fixContext.model ?? 'default'} does not match worker ${workerRunner}/${expectedWorkerModel}; relaunching with worker model`,
        );
      }
      debugReviewLog(`[review] run ${runId.slice(0, 8)} — recovered fix prompt ${delivery.status}`);
      const acceptedFixTurn = fixContext.promptAcceptance?.turnToken ?? fixContext.nativeCommandId;
      if (
        delivery.status === 'deferred' &&
        acceptedFixTurn &&
        (await reviewFixTurnIsActive(vars, runId, workerRunner, acceptedFixTurn))
      )
        delivery = { status: 'delivered', turnToken: acceptedFixTurn };
      let deliveryContext = fixContext;
      // Reconcile one delivery, with at most one replacement of a missing runner.
      for (let replacement = 0; replacement < 2 && !fixSignal; replacement += 1) {
        if (delivery.status === 'deferred') {
          setProgressDetail(
            runId,
            'Recovered reviewer findings; reconciling fix prompt acknowledgement...',
          );
          const reconciled = await reconcileRecoveredFixPromptDelivery(
            vars,
            runId,
            deliveryContext,
            FIX_PROMPT_RECOVERY_DEPS,
            {
              isActive: () => reviewFixHasActivity(vars, runId, workerRunner),
              readMatchingSignal: async () => {
                fixSignal = matchingFixSignal(
                  await readOptionalReviewFixSignal(vars, fixSignalPath),
                );
                return Boolean(fixSignal);
              },
            },
          );
          if (reconciled.status === 'signal-present') break;
          delivery = reconciled;
          // The operator's Replay found no proof again: only a new send can move this round.
          if (
            delivery.status === 'blocked' &&
            delivery.reason === REVIEW_FIX_DELIVERY_UNCONFIRMED &&
            operatorReplayedSinceSend(runId, fixContext.id)
          )
            delivery = { status: 'relaunch-required' };
        }
        if (delivery.status !== 'relaunch-required' || replacement > 0) break;
        if (!(await relaunchWorkerForFix(vars, workerRunner, model, runId))) {
          delivery = { status: 'blocked', reason: 'Review-fix worker relaunch failed' };
          break;
        }
        deliveryContext =
          getRun(runId)?.agentContexts?.find(
            (candidate) => candidate.role === 'review-fix' && candidate.taskFile,
          ) ?? fixContext;
        // The relaunch recorded what it handed over: its marker says whether a send remains.
        delivery = await resumeReviewFixPromptDelivery(vars, runId, deliveryContext);
      }
      if (delivery.status !== 'delivered' && delivery.status !== 'deferred') {
        fixSignal = matchingFixSignal(await readOptionalReviewFixSignal(vars, fixSignalPath));
        if (!fixSignal) {
          // The engine holds a step error with agents maybe running on the worker-left-running card.
          if (delivery.reason === REVIEW_FIX_DELIVERY_UNCONFIRMED && fixSendMayBeExecuting())
            throw new ReviewFixDeliveryError(delivery.reason);
          if (
            !(await settleRecoveredFixContext('blocked', fixContext.signalAttemptId ?? undefined))
          )
            return null;
          const reason =
            delivery.reason ?? 'Recovered review fix worker could not accept its prompt';
          return undeliveredReviewFixResult({
            result: priorResult,
            reason,
            run: getRun(runId),
            retryCount: recoveredRetryCount,
            maxRetries,
            start,
            attempts: [
              {
                mode,
                loopNumber: reviewedLoop,
                verdict: 'issues',
                unresolvedCount: issues.length,
                issues,
                validationDepth,
              },
            ],
            readSnapshot: async () =>
              (
                await readPersistedReviewSnapshot(
                  vars,
                  taskDir,
                  reviewedLoop,
                  findingsArtifactScope,
                )
              )?.snapshot,
          });
        }
      }
      if (!fixSignal) {
        const fixActive =
          delivery.status === 'delivered' &&
          delivery.turnToken &&
          (await reviewFixTurnIsActive(vars, runId, workerRunner, delivery.turnToken));
        if (runSupersededSince(getRun(runId), recoveryGeneration)) return null;
        updateRun(runId, { status: fixActive ? 'fixing' : 'reconciling' });
        const fixTaskPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
        const fixWatcher = startProgressWatcher(vars, fixTaskPath, runId, 'Fix', {
          isCurrent: captureNativeReviewOperationCheck(),
        });
        let waitFailure: unknown;
        try {
          const deliveredTurnToken =
            delivery.status === 'delivered' ? delivery.turnToken : undefined;
          fixSignal = await waitForWorkerSignal(
            vars,
            taskDir,
            FEEDBACK_TIMEOUT_MS,
            rawSignal ?? '',
            () => reviewFixHasActivity(vars, runId, workerRunner, deliveredTurnToken),
            () =>
              getRun(runId)?.agentContexts?.find((context) => context.id === fixContext.id)
                ?.signalAttemptId ?? undefined,
            (attemptId) => {
              expiredAttemptId = attemptId;
            },
            getRunnerDefinition(workerRunner, getRun(runId)?.scripted).feedbackTiming?.pollMs,
          );
        } catch (error) {
          waitFailure = error;
          throw error;
        } finally {
          await finishReviewCleanup(waitFailure, [() => fixWatcher.stop()]);
        }
      }
    }

    if (!fixSignal) {
      debugReviewLog(
        `[review] run ${runId.slice(0, 8)} — timeout waiting for recovered worker fix`,
      );
      if (!expiredAttemptId || !(await settleRecoveredFixContext('failed', expiredAttemptId)))
        return null;
      // Keep the path-scoped watch alive for a same-run successor attempt. A running
      // signal can adopt a new opaque attempt immediately after the settlement CAS;
      // role-scoped teardown here would then remove the successor's observability.
      if (maxRetries <= 1)
        return {
          verdict: 'issues',
          issues,
          validationDepth,
          retryCount: recoveredRetryCount,
          maxRetries,
          feedbackSent: true,
          attempts: [
            {
              mode,
              loopNumber: reviewedLoop,
              verdict: 'issues',
              unresolvedCount: issues.length,
              validationDepth,
            },
          ],
          durationMs: Date.now() - start,
        };
      return await runReviewRetryLoop({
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
        reviewResult: priorResult,
        retryCount: recoveredRetryCount,
        validationDepth,
        artifactScope,
        mode,
        feedbackAlreadySent: true,
      });
    }

    // The watcher can bind an attempt id after recovery starts. Use the terminal
    // signal's authoritative id instead of the entry-time context snapshot, or
    // the settlement CAS can discard a fix that actually completed.
    const terminalAttemptId = fixSignal.attemptId ?? fixContext.signalAttemptId;
    // This pass's own terminal signal proves a reserved repair reached the worker.
    reservedFixPass?.onDelivered?.();

    const workerBlockReason =
      fixSignal.status === 'blocked'
        ? (fixSignal.reason ?? 'worker blocked during review fix')
        : null;
    if (
      !(await settleRecoveredFixContext(
        fixContextStatusForSignal(fixSignal.status),
        terminalAttemptId,
        { lastSignalAt: new Date().toISOString() },
      ))
    )
      return null;
    // Keep the reusable fix-context watch; the next review round uses the same files.
    const fixDelta = await withNativeReviewMutation(() =>
      captureFixDeltaSnapshot(vars, taskDir, recheckLoop, fixBaseSha, artifactScope),
    );
    if (runSupersededSince(getRun(runId), recoveryGeneration)) return null;
    const initialAttempt: ReviewAttempt = {
      mode: priorResult.mode ?? mode,
      session: priorResult.session,
      usage: priorResult.usage,
      loopNumber: reviewedLoop,
      verdict: 'issues',
      unresolvedCount: issues.length,
      issues,
      validationDepth,
      ...(reviewSnapshot ? { reviewSnapshot } : {}),
    };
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
          initialAttempt,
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
    const completedFix = await completeReviewFix(
      vars,
      runId,
      fixSignal,
      priorResult,
      ownerReview?.attempts?.length ? ownerReview.attempts : [initialAttempt],
      fixDelta,
      recoveredRetryCount,
      maxRetries,
      start,
      PRODUCTION_DEPS,
    );
    if (completedFix) return completedFix;
    // Restart recovery stops at the no-verdict cap like the retry loop (ADR-063 Amendment 2).
    const capRun = getRun(runId);
    const capReason = capRun && (await reviewNoVerdictCapReason(capRun));
    // A worker that blocked mid-fix keeps its block; the cap only stops the re-review.
    if (capReason && workerBlockReason)
      return {
        verdict: 'blocked',
        reason: `${workerBlockReason}; ${capReason}`,
        issues,
        validationDepth,
        usage: priorResult.usage,
        reviewSnapshot: priorResult.reviewSnapshot,
        fixDelta: fixDelta.snapshot,
        attempts: [
          initialAttempt,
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
    if (capReason)
      return {
        ...priorResult,
        reason: capReason,
        fixDelta: fixDelta.snapshot,
        attempts: [initialAttempt],
        timeline: initialAttempt.timeline ?? [],
        retryCount: recoveredRetryCount,
        maxRetries,
        // The fix reached the worker; an operator's Request Review re-reviews it.
        feedbackSent: true,
        recoveryContinuationPending: false,
        durationMs: Date.now() - start,
      };
    setProgressDetail(
      runId,
      `${workerBlockReason ? 'Worker made partial fixes before blocking' : 'Worker fix complete'}; running ${reviewRunner} re-review (${recheckLoop})...`,
    );
    updateRun(runId, { status: 'reviewing' });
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
        vars,
        reviewRunner,
        model,
        taskDir,
        slotId,
        runId,
        reviewTimeoutMs,
        recheckLoop,
        validationDepth,
        artifactScope,
        rereview ? 'warm' : mode,
        effort,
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
        attempts: [initialAttempt],
        retryCount: recoveredRetryCount,
        maxRetries,
        feedbackSent: true,
        recoveryContinuationPending: false,
        durationMs: Date.now() - start,
      };
    }
    const seededReviewResult = {
      ...retryResult,
      fixDelta: fixDelta.snapshot,
      artifactPaths: [...(retryResult.artifactPaths ?? []), ...fixDelta.artifactPaths],
    };
    if (workerBlockReason) {
      const reviewed = retryResult.incomplete ? priorResult : retryResult;
      const pending =
        !retryResult.incomplete &&
        retryResult.verdict === 'issues' &&
        retryResult.issues.length > 0;
      const secondAttempt = blockedReviewAttempt(
        reviewAttemptFromResult(
          retryResult,
          recheckLoop,
          fixDelta.snapshot,
          fixDelta.artifactPaths,
        ),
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
        attempts: [initialAttempt, secondAttempt],
        timeline: secondAttempt.timeline,
        retryCount: recoveredRetryCount,
        maxRetries,
        feedbackSent: !pending,
        recoveryContinuationPending: pending,
        durationMs: Date.now() - start,
      };
    }
    return await runReviewRetryLoop({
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
      reviewResult: seededReviewResult,
      retryCount: recoveredRetryCount,
      validationDepth,
      artifactScope,
      mode,
      feedbackAlreadySent: true,
    });
  } catch (error) {
    recoveryFailure = error;
    throw error;
  } finally {
    const parentRun = getRun(runId);
    await finishReviewCleanup(recoveryFailure, [
      async () => {
        // A worker that may be executing the fix keeps its mark helper on REVIEW-FIX.md.
        if (!nativeReviewOperationIsCurrent() || (recoveryFailure && fixSendMayBeExecuting()))
          return;
        await withNativeReviewMutation(() =>
          restoreWorkerChecklistTargetFromSlot(
            vars,
            taskDir,
            parentRun
              ? { flowType: parentRun.flowType, mode: parentRun.mode ?? undefined }
              : undefined,
          ),
        );
      },
    ]);
  }
}

// ─── Feedback to worker ───

export interface FixDeliveryRetryResult {
  sent: boolean;
  /** Target the last send went to — may differ from the stored one after re-resolution. */
  target: string;
  /** Total send attempts including the initial deferred one. */
  attempts: number;
  /** Session pane inventory from the last re-resolution, for terminal errors. */
  seenWindows: string[];
}

/**
 * Retry a deferred fix-task send until it lands or the window closes. Before
 * each retry the worker pane is re-resolved until a prompt might have been
 * sent, then retries remain bound to that pane. Bails early when the run
 * reaches a terminal status underneath the loop.
 */
export async function retryDeferredFixDelivery({
  runId,
  target,
  send,
  rediscover,
  persistTarget,
  getRun: getRunDep,
  shouldAbort = () => false,
  isTargetBound = () => false,
  deferredReason,
  turnInProgress = async () => false,
  retryIntervalMs = REVIEW_DELIVERY_RETRY_INTERVAL_MS,
  retryWindowMs = REVIEW_DELIVERY_RETRY_WINDOW_MS,
}: {
  runId: string;
  target: string;
  send: (target: string) => Promise<boolean>;
  rediscover: (storedTarget: string) => Promise<WorkerPaneRediscovery>;
  persistTarget: (target: string, window: string | null) => Promise<void>;
  getRun: typeof getRun;
  shouldAbort?: () => boolean;
  isTargetBound?: () => boolean;
  deferredReason?: () => string | null;
  /** The worker is mid-turn: its busy time does not count against the retry window. */
  turnInProgress?: (target: string) => Promise<boolean>;
  retryIntervalMs?: number;
  retryWindowMs?: number;
}): Promise<FixDeliveryRetryResult> {
  let deadline = Date.now() + retryWindowMs;
  let currentTarget = target;
  let sent = false;
  let attempt = 1;
  let seenWindows: string[] = [];
  while (!sent && !shouldAbort() && Date.now() < deadline) {
    const current = getRunDep(runId);
    if (!current || isTerminalRunStatus(current.status)) {
      console.warn(
        `[review] run ${runId.slice(0, 8)} — abandoning fix delivery retries: run is ${current?.status ?? 'gone'}`,
      );
      break;
    }
    attempt += 1;
    console.warn(
      `[review] run ${runId.slice(0, 8)} — fix task send deferred (attempt ${attempt - 1}); ${deferredReason?.() || 'delivery not yet acknowledged'}, retrying in ${retryIntervalMs / 1000}s`,
    );
    await new Promise((r) => setTimeout(r, retryIntervalMs));
    if (!isTargetBound()) {
      const rediscovery = await rediscover(currentTarget);
      if (rediscovery.seenWindows.length > 0) seenWindows = rediscovery.seenWindows;
      if (rediscovery.target && rediscovery.target !== currentTarget) {
        console.warn(
          `[review] run ${runId.slice(0, 8)} — fix delivery target ${currentTarget} no longer hosts the runner; adopting ${rediscovery.target}`,
        );
        currentTarget = rediscovery.target;
        await persistTarget(currentTarget, rediscovery.window);
      }
    }
    sent = await send(currentTarget);
    // A worker mid-turn is not refusing the task: the window restarts, so it lands at turn end.
    if (!sent && (await turnInProgress(currentTarget))) deadline = Date.now() + retryWindowMs;
  }
  return { sent, target: currentTarget, attempts: attempt, seenWindows };
}

async function sendFeedbackToWorker(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  issues: ReviewIssue[],
  taskDir: string,
  runId: string,
  fixBaseSha: string | null,
  findingsArtifactScope?: string | null,
): Promise<FixDeliveryAcceptance> {
  return withNativeReviewMutation(() =>
    sendOwnedFeedbackToWorker(vars, issues, taskDir, runId, fixBaseSha, findingsArtifactScope),
  );
}

async function sendOwnedFeedbackToWorker(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  issues: ReviewIssue[],
  taskDir: string,
  runId: string,
  fixBaseSha: string | null,
  findingsArtifactScope?: string | null,
): Promise<FixDeliveryAcceptance> {
  assertNativeReviewOperationCurrent();
  const run = getRun(runId);
  const project = run?.project;
  if (!project) throw new Error(`Cannot send review feedback without a project for run ${runId}`);
  await prepareRetainedRunCapabilities(runId);
  assertNativeReviewOperationCurrent();

  const runtimeDir = await resolveProjectRuntimeDir(project);
  const expanded = await expandReviewFixTemplate(vars, taskDir, run, issues);

  // Clear any stale fix-pass signal before sending new feedback.
  const fixSignalPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  const priorPrimaryContext = run ? selectAgentContext(run, { role: 'primary' }) : null;
  const priorFixContext = run?.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.signalFile,
  );
  const replacementOwner = priorFixContext ?? priorPrimaryContext;
  const replacementReadySignal = replacementOwner?.signalFile
    ? await readLaunchAckSignalSnapshot(vars, replacementOwner.signalFile)
    : null;
  assertNativeReviewOperationCurrent();
  await removeSlotFiles(vars, [fixSignalPath]);
  const fixSignalBaseline = await readOptionalSlotFile(vars, fixSignalPath);
  const fixLaunchAckBaseline = await readLaunchAckSignalSnapshot(vars, fixSignalPath);
  assertNativeReviewOperationCurrent();

  // Write the fix task to a file on the slot
  await writeTextFileOnSlot(
    vars,
    taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist),
    expanded,
  );
  // Freshly expanded from the template just above: the one place a review-fix
  // checklist's optional declarations may be (re)frozen.
  await syncChecklistTargetForRole(vars, taskDir, 'review-fix', {
    ciBaseRef: fixBaseSha,
    templateJustWritten: true,
  });
  assertNativeReviewOperationCurrent();

  const fixTaskRel = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  if (run.transport === 'native') {
    const attemptStartedAt = new Date().toISOString();
    const basePrompt = await resolveWorkerDispatchPrompt(project, {
      taskFile: fixTaskRel,
      taskDir,
    });
    const context = await prepareNativeFix({
      runId,
      taskFile: fixTaskRel,
      signalFile: taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal),
      attemptStartedAt,
      prompt: reviewFixPrompt(basePrompt, taskDir, fixTaskRel, attemptStartedAt),
      fixBaseSha,
      artifactScope: findingsArtifactScope,
    });
    const deadline = Date.now() + RUNNER_LAUNCH_READY_TIMEOUT_MS;
    do {
      const delivery = await deliverNativeFix(runId, context.id);
      if (delivery.status === 'delivered')
        return { signalBaseline: fixSignalBaseline, turnToken: delivery.turnToken };
      if (delivery.status === 'relaunch-required') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    // Keep the durable attempt and checklist selected while acceptance is uncertain.
    throw new ReviewFixDeliveryError('Native fix acceptance needs reconciliation');
  }
  try {
    // Mark REVIEW-FIX.md as the active task file for progress tracking
    updateRun(runId, { activeTaskFile: fixTaskRel });
    const primaryTarget = await resolveAgentTarget(vars.slotId, { runId, role: 'primary' });
    const session = primaryTarget.session;
    const currentRun = getRun(runId);
    const primaryContext = currentRun ? selectAgentContext(currentRun, { role: 'primary' }) : null;
    const roleWindowName = primaryContext?.target?.window ?? null;
    let workerTarget = await ensureTmuxTargetReadyForRelaunch(
      vars,
      session,
      primaryTarget.target,
      roleWindowName,
      run?.flowType,
    );
    // Derive the window name from the primary worker's target so resolveAgentTarget
    // can route back to the correct pane if the stored context is used.
    const workerWindowSep = workerTarget.indexOf(':');
    const workerWindow =
      workerWindowSep === -1
        ? null
        : workerTarget.slice(workerWindowSep + 1).split('.', 1)[0] || null;
    const fixAttemptStartedAt = new Date().toISOString();
    const fixContext = await upsertAgentContext(runId, 'review-fix', {
      status: 'working',
      attemptStartedAt: fixAttemptStartedAt,
      reviewFixAttempt: getRun(runId)?.engineState?.reviewFixAttempt,
      artifactScope: findingsArtifactScope,
      signalAttemptId: undefined,
      promptDeliveryStartedAt: undefined,
      promptAcceptance: undefined,
      deliveryBaselineRef: fixBaseSha ?? undefined,
      taskFile: taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist),
      signalFile: taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal),
      runner: run?.metrics.runner ?? null,
      model: run?.metrics.model ?? null,
      target: { session, window: workerWindow, pane: null, target: workerTarget },
    });
    if (!fixContext) throw new ReviewFixDeliveryError('Review fix context changed before delivery');
    await watchContext(vars.slotId, fixContext);

    // Send single-line command to the worker's original pane
    const fixTaskFile = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
    const baseCmd = await resolveWorkerDispatchPrompt(project, {
      taskFile: fixTaskFile,
      taskDir,
    });
    const runner = normalizeRunner(run?.metrics.runner);
    let lastRetainedHoldReason: string | null = null;
    let terminalRetainedHoldReason: string | null = null;
    let runnerOutOfQuota: string | null = null;
    let structuredDeliveryAccepted = false;
    let runnerReplaced = false;
    let acceptedTurnToken: string | undefined;
    let acceptedDeliveryStartedAt: string | undefined;
    let acceptedGeneration: number | undefined;
    let promptSendAttempted = false;
    let deliveryBoundaryRecorded = false;
    const loggedRetainedHoldReasons = new Set<string>();
    const deliverFixPrompt = async (target: string, forceBusyPoll = false): Promise<boolean> => {
      if (terminalRetainedHoldReason || runnerOutOfQuota) return false;
      const latestRun = getRun(runId);
      const latestPrimaryContext = latestRun
        ? selectAgentContext(latestRun, { role: 'primary' })
        : null;
      const deliveryStartedAt = fixAttemptStartedAt;
      const deliveryGeneration = latestRun?.engineState?.generation ?? 0;
      const deliveryOptions = {
        vars,
        target,
        runnerId: runner,
        sessionId: latestPrimaryContext?.runnerSessionId,
        sessionPath: latestPrimaryContext?.runnerSessionPath,
        model: latestRun?.metrics.model,
        effort: latestRun?.effort,
        prompt: reviewFixPrompt(
          baseCmd,
          taskDir,
          fixTaskFile,
          deliveryStartedAt ?? fixAttemptStartedAt,
        ),
        safetyTier: latestRun?.safetyTier,
        modelQuestions: modelQuestionsForRun(latestRun),
        harnessProfileId: explicitPiHarnessProfileForRun(latestRun, runner),
        runtimeDir,
        taskDir,
        taskFile: fixTaskFile,
        replacementReadySignalPath: replacementOwner?.signalFile,
        replacementReadySignalAttemptId: replacementOwner?.signalAttemptId,
        replacementReadySignal,
        launchAckSignalPath: fixSignalPath,
        launchAckBaseline: fixLaunchAckBaseline,
        priorPromptSendAttempted: promptSendAttempted,
        onPromptMutationStart: async () => {
          if (!deliveryBoundaryRecorded) {
            await FIX_PROMPT_RECOVERY_DEPS.recordDeliveryBoundary?.(
              runId,
              fixContext,
              deliveryStartedAt,
              deliveryGeneration,
            );
            deliveryBoundaryRecorded = true;
          }
          promptSendAttempted = true;
        },
        onPromptMutationConfirmedUntouched: async () => {
          await FIX_PROMPT_RECOVERY_DEPS.recordDeliveryBoundary?.(
            runId,
            fixContext,
            undefined,
            deliveryGeneration,
          );
          deliveryBoundaryRecorded = false;
          promptSendAttempted = false;
        },
        recovery: { runId },
        sendLogPrefix: 'review',
        forceBusyPoll,
      };
      const retained = await deliverPromptToLiveRunner({
        ...deliveryOptions,
        promptMarker: REVIEW_FIX_CHECKLIST_TARGET.checklist,
      });
      promptSendAttempted =
        promptSendAttempted || retained.delivered || retained.sendAttempted === true;
      if (retained.delivered) {
        structuredDeliveryAccepted = retained.acknowledgement === 'structured';
        runnerReplaced = retained.runnerReplaced === true;
        acceptedTurnToken = retained.turnToken;
        acceptedDeliveryStartedAt = deliveryStartedAt;
        acceptedGeneration = deliveryGeneration;
        return true;
      }
      if (retained.disposition === 'hold') {
        lastRetainedHoldReason = retained.reason;
        if (retained.retryable === false) terminalRetainedHoldReason = retained.reason;
        const { blocker } = await readRunnerLaunchBlocker(vars, target, runner);
        runnerOutOfQuota = blocker?.kind === 'usage-limit' ? blocker.summary : null;
        if (!loggedRetainedHoldReasons.has(retained.reason)) {
          loggedRetainedHoldReasons.add(retained.reason);
          console.warn(`[review] retained worker handoff held: ${retained.reason}`);
        }
        return false;
      }
      return false;
    };
    let sent = await deliverFixPrompt(workerTarget);
    let deliverySeenWindows: string[] = [];
    if (!sent && !terminalRetainedHoldReason && !runnerOutOfQuota) {
      // A busy worker is the NORMAL state of a healthy worker — it is usually
      // busy doing this very run's work when the review lands. Two immediate
      // probes failed the same run three times in one day (02866fe6) while the
      // worker was mid-merge and picked the task up instantly once idle. So:
      // keep retrying on an interval until the worker accepts or the window
      // closes, bailing early if the run is cancelled underneath us. Each
      // retry re-resolves the worker pane until a send has been attempted.
      const retry = await retryDeferredFixDelivery({
        runId,
        retryIntervalMs: getRunnerDefinition(runner, getRun(runId)?.scripted).feedbackTiming
          ?.retryMs,
        retryWindowMs: getRunnerDefinition(runner, getRun(runId)?.scripted).feedbackTiming
          ?.retryWindowMs,
        target: workerTarget,
        send: (retryTarget) => deliverFixPrompt(retryTarget, true),
        rediscover: (storedTarget) =>
          rediscoverAcceptingWorkerPane(vars, session, runner, storedTarget),
        persistTarget: async (adopted, window) => {
          const corrected = { session, window, pane: null, target: adopted };
          await upsertAgentContext(runId, 'review-fix', { target: corrected });
          // Route later role-targeted sends to the same pane — but never
          // fabricate a primary context that dispatch did not create.
          const workerRole = primaryRoleForFlow(getRun(runId)?.flowType);
          if (getRun(runId)?.agentContexts?.some((ctx) => ctx.role === workerRole)) {
            await upsertAgentContext(runId, workerRole, { target: corrected });
          }
        },
        getRun,
        // A long turn must not let a superseded review deliver its old fix after the turn ends.
        shouldAbort: () =>
          terminalRetainedHoldReason != null ||
          runnerOutOfQuota != null ||
          !nativeReviewOperationIsCurrent(),
        isTargetBound: () => promptSendAttempted,
        deferredReason: () => lastRetainedHoldReason,
        turnInProgress: (retryTarget) => runnerTurnIsActive(vars, retryTarget, runner),
      });
      assertNativeReviewOperationCurrent();
      sent = retry.sent;
      workerTarget = retry.target;
      deliverySeenWindows = retry.seenWindows;
      console.log(
        `[review] run ${runId.slice(0, 8)} — fix task ${sent ? `sent after ${retry.attempts} attempt(s)` : `NOT delivered after ${retry.attempts} attempt(s) over ${Math.round(REVIEW_DELIVERY_RETRY_WINDOW_MS / 60_000)}min`}: ${fixTaskFile}`,
      );
    } else if (sent) {
      // Always-on: delivery state is the first question when a fix loop stalls.
      console.log(`[review] run ${runId.slice(0, 8)} — fix task sent: ${fixTaskFile}`);
    }
    if (!sent) {
      // Waiting on a fix the worker never received would burn the whole
      // FEEDBACK_TIMEOUT; fail loudly instead. Clear the fix context created
      // above (it was optimistically marked working and watched); the catch
      // below restores the worker checklist target and active task file.
      await markAgentContextStatus(runId, 'review-fix', 'failed');
      await unwatchContext(vars.slotId, 'review-fix');
      const seenSummary =
        deliverySeenWindows.length > 0 ? deliverySeenWindows.join('; ') : 'none inspected';
      const retainedSummary = lastRetainedHoldReason
        ? ` Retained-session handoff: ${lastRetainedHoldReason}.`
        : '';
      if (runnerOutOfQuota)
        throw new RunnerOutOfQuotaError(
          `Runner out of quota: ${runnerOutOfQuota} Fix delivery and the relaunch stopped (${fixTaskFile}).`,
        );
      const failureSummary = terminalRetainedHoldReason
        ? 'review fix task delivery stopped after the retained runner was replaced but did not acknowledge the prompt'
        : `review fix task delivery kept deferring for ${Math.round(REVIEW_DELIVERY_RETRY_WINDOW_MS / 60_000)}min — worker never accepted the prompt`;
      throw new ReviewFixDeliveryError(
        `${failureSummary} (${fixTaskFile}).${retainedSummary} Pane re-resolution found no accepting runner pane in session ${session} (windows seen: ${seenSummary}). Escape: replay the review step after restoring runner observability.`,
      );
    }
    await recordReviewFixRunnerSession(vars, runId, runner, workerTarget, { runnerReplaced });
    if (structuredDeliveryAccepted) {
      if (acceptedTurnToken && acceptedDeliveryStartedAt && acceptedGeneration !== undefined)
        await rememberReviewFixTurn(
          runId,
          runner,
          acceptedTurnToken,
          acceptedDeliveryStartedAt,
          acceptedGeneration,
        );
      return {
        signalBaseline: fixSignalBaseline,
        ...(acceptedTurnToken ? { turnToken: acceptedTurnToken } : {}),
      };
    }
    // sent=true only proves keystrokes were injected and Enter pressed. Without a
    // prompt receipt, only the worker's own fix signal proves it took the task: a
    // busy pane keeps changing while the prompt can still sit unsent in its composer.
    const acknowledged = await workerAcknowledgesFixTask(async () => {
      const raw = await readOptionalSlotFile(vars, fixSignalPath);
      return raw != null && raw !== fixSignalBaseline;
    });
    if (!acknowledged) {
      console.warn(
        `[review] run ${runId.slice(0, 8)} — fix task sent but the worker wrote no fix signal within ${REVIEW_DELIVERY_PROBE_TIMEOUT_MS / 1000}s; treating as delivery failure`,
      );
      await markAgentContextStatus(runId, 'review-fix', 'failed');
      await unwatchContext(vars.slotId, 'review-fix');
      throw new ReviewFixDeliveryError(
        `review fix task was sent but the worker never acknowledged it: no prompt receipt and no fix signal (${fixTaskFile})`,
      );
    }
    return { signalBaseline: fixSignalBaseline };
  } catch (err) {
    await restoreWorkerChecklistTargetFromSlot(
      vars,
      taskDir,
      run ? { flowType: run.flowType, mode: run.mode ?? undefined } : undefined,
    );
    clearRunActiveTaskFile(runId, fixTaskRel);
    throw err;
  }
}

// ─── Helpers ───

/** Retain the existing delivery receipt so later gate reads can bind the same turn. */
async function rememberReviewFixTurn(
  runId: string,
  runner: string,
  turnToken: string,
  deliveryStartedAt: string,
  generation: number,
): Promise<void> {
  const run = getRun(runId);
  const fix = run && selectAgentContext(run, { role: 'review-fix' });
  if (!run || !fix?.runnerSessionId || !fix.runnerSessionPath) return;
  if (runSupersededSince(run, generation)) return;
  const promptAcceptance = {
    runner,
    deliveryStartedAt,
    turnToken,
    observedAt: Date.now(),
    sessionId: fix.runnerSessionId,
    sessionPath: fix.runnerSessionPath,
  };
  await upsertAgentContext(
    runId,
    'review-fix',
    { id: fix.id },
    {
      guard: async () => !runSupersededSince(getRun(runId), generation),
      resolvePatch: (current) =>
        current?.promptDeliveryStartedAt === deliveryStartedAt &&
        current.runnerSessionId === fix.runnerSessionId &&
        current.runnerSessionPath === fix.runnerSessionPath
          ? { promptAcceptance }
          : null,
      mirrorIf: (slot) => slot.current_run_id === runId,
    },
  );
}

const REVIEW_DELIVERY_PROBE_TIMEOUT_MS = 60_000;
// Fix-task delivery retry: a worker mid-task is busy for minutes, not seconds.
// 30s spacing over a 15min window rides out a long merge/validation turn; the
// loop bails early when the run is cancelled underneath it.
const REVIEW_DELIVERY_RETRY_INTERVAL_MS = 30_000;
const REVIEW_DELIVERY_RETRY_WINDOW_MS = 15 * 60_000;
const REVIEW_DELIVERY_PROBE_POLL_MS = 5_000;
// Observed wedges hit at ~90%+ context usage (260–292k tokens); relaunch below that.
const REVIEW_FIX_RELAUNCH_CTX_PCT = 90;

async function readWorkerContextPct(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  runId: string,
): Promise<number | null> {
  if (getRun(runId)?.transport === 'native') return null;
  const provider = getRunnerStatusProvider(runner);
  if (!provider) return null;
  try {
    const resolved = await resolveAgentTarget(vars.slotId, { runId, role: 'primary' });
    return await provider.getContextPct(vars, resolved.target);
  } catch (err) {
    // The ctx reading is an optional pre-check: null means "unknown" and the
    // post-send responsiveness probe still guards the wedged-REPL case, so a
    // failed probe must not abort the fix loop.
    console.warn(
      `[review] run ${runId.slice(0, 8)} — context-pct probe failed: ${(err as Error).message}`,
    );
    return null;
  }
}

/** Polls the worker's fix signal, the only acknowledgement left without a prompt receipt. */
async function workerAcknowledgesFixTask(signalChanged: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + REVIEW_DELIVERY_PROBE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, REVIEW_DELIVERY_PROBE_POLL_MS));
    if (await signalChanged()) return true;
  }
  return signalChanged();
}

/**
 * Bind the review-fix role to the runner session that just accepted the
 * fix prompt. A retained worker keeps its own session, so the fix role adopts
 * it. A fix relaunch, or a delivery that respawned the runner with the prompt
 * (`runnerReplaced`), started a new session: it is captured against the
 * delivery pane and bound to the worker role as well, so each fix round's
 * session gets its own usage receipt on the run.
 */
export async function recordReviewFixRunnerSession(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId: string,
  runner: string,
  deliveryTarget: string,
  { runnerReplaced = false }: { runnerReplaced?: boolean } = {},
): Promise<void> {
  const latest = getRun(runId);
  const workerRole = primaryRoleForFlow(latest?.flowType);
  const workerContext = latest?.agentContexts?.find((ctx) => ctx.role === workerRole);
  const retained = resolvePersistedRunnerSessionBinding([
    {
      label: 'retained review worker context',
      runnerSessionId: workerContext?.runnerSessionId,
      runnerSessionPath: workerContext?.runnerSessionPath,
    },
  ]);
  if (retained.binding && !runnerReplaced) {
    await recordRunnerSessionForRole({
      runId,
      role: 'review-fix',
      session: retained.binding,
      captureLabel: 'retained review worker session',
    });
    return;
  }
  if (runnerReplaced) {
    // The bound session no longer receives the prompt. A capture that finds no transcript yet
    // must leave the roles unbound, not on the replaced session.
    await upsertAgentContext(runId, 'review-fix', clearedRunnerSessionContextPatch());
    if (workerContext)
      await upsertAgentContext(runId, workerRole, clearedRunnerSessionContextPatch());
  }
  const deliveryPane = await resolveExactTmuxWindowPane(vars, deliveryTarget);
  const relaunched = await captureAndRecordRunnerSession({
    vars,
    runner,
    runId,
    role: 'review-fix',
    captureLabel: 'review fix relaunch',
    capture: {
      paneId: deliveryPane?.paneId ?? null,
      slotId: vars.slotId,
      excludedSessionId: retained.binding?.runnerSessionId,
      excludedSessionPath: retained.binding?.runnerSessionPath,
    },
  });
  if (workerContext) {
    await recordRunnerSessionForRole({
      runId,
      role: workerRole,
      session: relaunched,
      paneId: deliveryPane?.paneId,
      captureLabel: 'review fix relaunch',
    });
  }
}

export { recoveredFixSignalMatches };

export async function relaunchWorkerForFix(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  model: string,
  runId: string,
): Promise<boolean> {
  assertNativeReviewOperationCurrent();
  await prepareRetainedRunCapabilities(runId);
  assertNativeReviewOperationCurrent();
  if (getRun(runId)?.transport === 'native') {
    await resumeNativeWorker(runId, {
      purpose: 'review-fix',
      assertCurrent: assertNativeReviewOperationCurrent,
    });
    return isWorkerAlive(vars, runner, runId);
  }
  const resolved = await resolveAgentTarget(vars.slotId, { runId, role: 'primary' });
  const parentRun = getRun(runId);
  const relaunchGeneration = parentRun?.engineState?.generation ?? 0;
  const projectVars = await loadProjectVars(parentRun?.project ?? vars.projectName);
  const workerShell = (command: string) =>
    wrapWorkerShellCommand(command, {
      vars,
      projectVars,
      projectJson: projectVars.projectJson,
      runDomain: parentRun?.domain,
    });
  const effectiveModel = resolveWorkerModel(parentRun, runner, model);
  const roleWindowName =
    parentRun?.agentContexts?.find((ctx) => ctx.role === primaryRoleForFlow(parentRun?.flowType))
      ?.target?.window ?? null;
  const runtimeDir = await resolveProjectRuntimeDir(parentRun?.project);
  const nodeSupport = await ensureNodeSupportBundle(vars, runtimeDir);
  const { admitWorkerLaunch } = await import('../run-engine/worker-launch-preflight.js');
  const assertPreflightCurrent = await admitWorkerLaunch({
    runId,
    vars,
    projectVars,
    supportDir: nodeSupport?.supportDir,
    wrapCommand: (command) => workerShell(withMachineEnv(command, vars)),
  });
  const workerTarget = await ensureTmuxTargetReadyForRelaunch(
    vars,
    resolved.session,
    resolved.target,
    roleWindowName,
    parentRun?.flowType,
  );
  const fixContext = parentRun?.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.taskFile,
  );
  // A finished attempt has nothing to replace: the next send starts its own, and reads its signal.
  const priorSignal = fixContext?.signalFile
    ? await readLaunchAckSignalSnapshot(vars, fixContext.signalFile)
    : null;
  const replacesAttempt = Boolean(
    fixContext?.attemptStartedAt &&
    fixContext.status !== 'complete' &&
    !isTerminalWorkerSignalStatus(priorSignal?.status),
  );
  // A launch carrying the prompt hands it over as a new send. Any other holds none, whatever its
  // predecessor had.
  const launchDeliveryStartedAt =
    replacesAttempt && !runnerNeedsPostLaunchPrompt(runner) ? new Date().toISOString() : undefined;
  const prompt =
    parentRun?.project && fixContext?.taskFile && fixContext.attemptStartedAt
      ? reviewFixPrompt(
          await resolveWorkerDispatchPrompt(parentRun.project, {
            taskFile: fixContext.taskFile,
            taskDir: path.posix.dirname(fixContext.taskFile),
          }),
          path.posix.dirname(fixContext.taskFile),
          fixContext.taskFile,
          launchDeliveryStartedAt ?? fixContext.attemptStartedAt,
        )
      : 'Continue working on the current TASK.md and review fix feedback.';
  // Inherit parent run's safety tier (ADR-023) so the relaunch stays on the same posture.
  const parentSafetyTier = parentRun?.safetyTier;
  const taskDir = parentRun
    ? await resolveWorkerTaskDir(vars, parentRun.project, parentRun.taskFile)
    : null;
  let launchCmd = buildLaunchCommand(vars, runner, effectiveModel, prompt, {
    effort: parentRun?.effort,
    safetyTier: parentSafetyTier,
    runtimeDir,
    taskDir: taskDir ?? undefined,
    taskFile: fixContext?.taskFile ?? parentRun?.activeTaskFile ?? parentRun?.taskFile ?? undefined,
    ...(await scriptedRelaunchOptions(runner, parentRun)),
    supportDir: nodeSupport?.supportDir,
    modelQuestions: modelQuestionsForRun(parentRun),
    harnessProfileId: explicitPiHarnessProfileForRun(parentRun, runner),
  });
  // In the respawned command, so the replaced worker is gone: its signal cannot confirm this one,
  // however late it wrote it and whatever its clock says.
  const clearReplacedSignal =
    replacesAttempt && fixContext?.signalFile
      ? `rm -f ${shellQuote(fixContext.signalFile)} && `
      : '';
  launchCmd = workerShell(`${clearReplacedSignal}${launchCmd}`);
  // Restart recovery reads this to tell what the worker holds: a send reaches disk before the
  // respawn, and the old worker's stays until the respawn has replaced it. The old worker's mark
  // start can have moved the attempt since the snapshot above.
  const recordLaunchBoundary = async () => {
    const current = getRun(runId)?.agentContexts?.find((context) => context.id === fixContext?.id);
    if (replacesAttempt && current)
      await recordReviewFixDeliveryBoundary(
        runId,
        current,
        launchDeliveryStartedAt,
        parentRun?.engineState?.generation ?? 0,
      );
  };
  await respawnTmuxWindowWithCommand(vars, workerTarget, launchCmd, {
    preserveWindowAfterExit: true,
    beforeRespawn: async () => {
      await assertPreflightCurrent();
      if (launchDeliveryStartedAt) await recordLaunchBoundary();
    },
  });
  if (!launchDeliveryStartedAt) await recordLaunchBoundary();
  const settleMs =
    getRunnerDefinition(runner).roleWindowStartupSettleMs ?? TMUX_WINDOW_RESPAWN_SETTLE_MS;
  if (settleMs) await new Promise((r) => setTimeout(r, settleMs));
  const run = getRun(runId);
  const workerRole = resolved.role ?? primaryRoleForFlow(run?.flowType);
  const windowSeparator = workerTarget.indexOf(':');
  const window =
    windowSeparator === -1
      ? null
      : workerTarget.slice(windowSeparator + 1).split('.', 1)[0] || null;
  // The respawned pane's id is what later reads that worker after it exits (COMPLETE's
  // progress check, restart recovery); a window name alone cannot tell it went away.
  // list-panes resolves named and numeric (`slot:1`) targets alike.
  // Best effort: the worker already runs, so a failed read is retried once it is proven live.
  const readPaneId = async () => {
    const listed = await resolveTmuxPaneId(vars, workerTarget).catch(() => null);
    return listed && /^%\d+$/.test(listed) ? listed : undefined;
  };
  const paneId = await readPaneId();
  const relaunchedTarget = {
    session: resolved.session,
    window,
    pane: null,
    target: workerTarget,
    ...(paneId ? { paneId } : {}),
  };
  await upsertAgentContext(runId, workerRole, {
    status: 'working',
    runner,
    model: effectiveModel,
    ...clearedRunnerSessionContextPatch(),
    target: relaunchedTarget,
  });
  // A finished pass stays settled: reopening it would let restart recovery credit its old
  // signal to the next round before that round's findings are sent.
  if (fixContext && replacesAttempt) {
    const updatedFixContext = await upsertAgentContext(runId, 'review-fix', {
      status: 'working',
      runner,
      model: effectiveModel,
      target: relaunchedTarget,
    });
    if (updatedFixContext) await watchContext(vars.slotId, updatedFixContext);
  }

  // A shell prompt can resemble a runner UI. Only the runner process proves launch.
  const verifyDeadline = Date.now() + RUNNER_LAUNCH_READY_TIMEOUT_MS;
  while (Date.now() < verifyDeadline) {
    if (await isWorkerAlive(vars, runner, runId)) {
      debugReviewLog(`[review] worker re-launched (${runner})`);
      const latePaneId = paneId ? undefined : await readPaneId();
      if (latePaneId) {
        const target = { ...relaunchedTarget, paneId: latePaneId };
        // Checked inside the context queue: a replay since this relaunch owns the contexts now.
        const resolvePatch = (current: AgentContext | undefined) =>
          current &&
          (getRun(runId)?.engineState?.generation ?? 0) === relaunchGeneration &&
          current.target?.target === workerTarget &&
          !current.target.paneId
            ? { target }
            : null;
        await upsertAgentContext(runId, workerRole, {}, { resolvePatch });
        if (fixContext && replacesAttempt)
          await upsertAgentContext(runId, 'review-fix', {}, { resolvePatch });
      }
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  console.warn(
    `[review] run ${runId.slice(0, 8)} — relaunch left no live ${runner} session in ${workerTarget}`,
  );
  await markAgentContextStatus(runId, workerRole, 'failed');
  if (fixContext && replacesAttempt) await markAgentContextStatus(runId, 'review-fix', 'failed');
  return false;
}

export async function waitForWorkerSignal(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  timeoutMs: number,
  baseline: string,
  turnActive?: () => Promise<boolean>,
  expectedAttemptId?: string | (() => string | undefined),
  onTimeout?: (expiredAttemptId: string | undefined) => void,
  pollMs = 2000,
): Promise<WorkerSignal | undefined> {
  const signalPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);

  const start = Date.now();
  let lastProgressAt = start;
  let lastObservedSignal = baseline;
  let lastExpectedAttemptId =
    typeof expectedAttemptId === 'function' ? expectedAttemptId() : expectedAttemptId;
  let nextTurnStateCheckAt = start;
  const turnStatePollMs = Math.min(10_000, Math.max(2_000, Math.floor(timeoutMs / 2)));
  const maxActiveMs = Math.max(timeoutMs, Math.min(FEEDBACK_MAX_ACTIVE_MS, timeoutMs * 4));
  while (Date.now() - start < maxActiveMs && Date.now() - lastProgressAt < timeoutMs) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, timeoutMs)));
    assertNativeReviewOperationCurrent();
    const expected =
      typeof expectedAttemptId === 'function' ? expectedAttemptId() : expectedAttemptId;
    if (expected !== lastExpectedAttemptId) {
      // Reconsider the current file when the context watcher adopts a new attempt.
      // The terminal write can race that persisted adoption and otherwise look unchanged.
      lastObservedSignal = baseline;
      lastExpectedAttemptId = expected;
    }
    const raw = await readOptionalReviewFixSignal(vars, signalPath);
    assertNativeReviewOperationCurrent();
    if (raw && raw !== lastObservedSignal) {
      lastObservedSignal = raw;
      try {
        const parsed: unknown = JSON.parse(raw);
        const normalized = normalizeWorkerSignal(parsed);
        const observed = normalized.ok ? normalized.signal : undefined;
        // A direct wait owns the changed file boundary and accepts its new attempt id.
        // Recovery waits are stricter: match the persisted id, or accept an id-less
        // legacy signal only while no id has been adopted by the durable context.
        const attemptMatches =
          typeof expectedAttemptId === 'function'
            ? expected
              ? observed?.attemptId === expected
              : !observed?.attemptId
            : !expected || observed?.attemptId === expected;
        if (attemptMatches) lastProgressAt = Date.now();
        const signal = observed ? terminalWorkerSignalFromRaw(raw) : undefined;
        if (signal && attemptMatches) return signal;
      } catch (err) {
        console.warn(`[review] failed to parse ${signalPath}: ${(err as Error).message}`);
      }
    }
    if (turnActive && Date.now() >= nextTurnStateCheckAt) {
      nextTurnStateCheckAt = Date.now() + turnStatePollMs;
      if (await turnActive()) lastProgressAt = Date.now();
    }
  }
  onTimeout?.(lastExpectedAttemptId);
  return undefined;
}
