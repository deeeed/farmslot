import path from 'node:path';

import {
  type AgentContext,
  isEvalReviewMaxRetries,
  isInteractiveDevRun,
  PipelineSteps,
  type ReviewMode,
  type ReviewSelection,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';
import {
  executionModelFromSelection,
  parseReviewSelection,
  runnerDefersOmittedEffort,
  workerModelFromSelection,
} from '@farmslot/review-dispatch';

import {
  normalizeRunner,
  runnerDefaultModel,
  runnerSupportsModel,
} from '../../runners/registry.js';
import { getRun } from '../../runs/store.js';
import { REVIEW_FIX_CHECKLIST_TARGET, taskDirRelPath } from '../../tasks/checklist-target.js';
import { reReviewContinuation } from '../review-agent.js';
import {
  persistedWarmReviewerSession,
  warmLineageScope,
  type WarmReviewerSession,
  WarmReviewRefusal,
} from '../session-mode.js';

import { type ReviewOptions, type ReviewResult } from './types.js';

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
  /** The fix rounds an eval trial opted in to; project config and callers cannot add one. */
  evalMaxRetries?: number;
}): number {
  if (opts.evalJudge) {
    const retries = opts.evalMaxRetries ?? 0;
    if (!isEvalReviewMaxRetries(retries))
      throw new Error(`Eval trial has an invalid reviewMaxRetries: ${retries}`);
    return retries;
  }
  const projectCap = Math.max(0, opts.configuredMaxRetries ?? 1);
  const requested = opts.requestedMaxRetries;
  const hasRequested = typeof requested === 'number' && Number.isFinite(requested);
  const base = opts.publicationReview
    ? Math.max(0, hasRequested ? Math.min(projectCap, requested) : projectCap)
    : Math.max(0, Math.min(5, hasRequested ? requested : projectCap));
  if (!opts.resume || opts.publicationReview) return base;
  return Math.max((opts.priorRetryCount ?? 0) + 1, base);
}

/**
 * The last validated round by the selected reviewer. REVIEW's own rounds have no artifact scope and
 * come before a publication review's, however late that one ran.
 */
export function replayedReviewContext(
  run: Pick<Run, 'agentContexts'>,
  selection?: ReviewSelection,
  lineageId?: string,
): AgentContext | undefined {
  const rounds = [...(run.agentContexts ?? [])]
    .reverse()
    .filter(
      (candidate) =>
        candidate.role === 'review' &&
        (!lineageId || candidate.reviewId === lineageId) &&
        (!selection ||
          (candidate.runner === selection.runner &&
            (!selection.model || candidate.model === selection.model))) &&
        (candidate.reviewResultValidatedAt || candidate.status === 'complete'),
    );
  return rounds.find((candidate) => !candidate.artifactScope) ?? rounds[0];
}

/** A replay continues the last validated round, never the project's first-pass default. */
export function reviewSessionForReplay(
  run: Run,
  selection?: ReviewSelection,
  lineageId?: string,
): WarmReviewerSession | undefined {
  const context = replayedReviewContext(run, selection, lineageId);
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

/**
 * The effort requested for the runner that will review. An effort was chosen with its own runner:
 * one configured for the project's reviewer, or sent for a reviewer a trial replaced, never
 * reaches another runner, which then takes its own default.
 */
export function requestedReviewEffort(
  config: { runner?: string; effort?: string | null },
  options: Pick<ReviewOptions, 'reviewRunner' | 'effort'>,
  reviewRunner: string,
): string | null {
  const configuredRunner = normalizeRunner(config.runner?.trim() || 'codex');
  if (options.effort !== undefined) {
    const chosenFor = options.reviewRunner?.trim()
      ? normalizeRunner(options.reviewRunner)
      : reviewRunner;
    return chosenFor === reviewRunner ? options.effort : null;
  }
  return configuredRunner === reviewRunner ? (config.effort ?? null) : null;
}

/** The effort a reviewer launches with. Throws when its runner does not accept the request. */
export function resolveReviewEffort(selection: {
  runner: string;
  model: string;
  effort: string | null;
  mode: ReviewMode;
}): string | null {
  // Warm keeps the recorded effort. An omitted Claude or Pi effort stays omitted here so
  // recovery can read the admitted context and Pi resolves against the execution node's catalog.
  return (
    (selection.mode === 'warm' || runnerDefersOmittedEffort(selection.runner)
      ? workerModelFromSelection(selection)
      : executionModelFromSelection(selection)
    ).effort ?? null
  );
}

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

/** The worker of a blocked fix pass reopened it and finished a newer attempt. */
export function blockedFixPassReopened(
  fixContext: Pick<AgentContext, 'signalAttemptId'>,
  fixSignal: Pick<WorkerSignal, 'attemptId'> | undefined,
): boolean {
  return Boolean(fixSignal?.attemptId && fixSignal.attemptId !== fixContext.signalAttemptId);
}

/** The operator replayed REVIEW since this send was recorded. */
export function operatorReplayedSinceSend(runId: string, contextId: string): boolean {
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
