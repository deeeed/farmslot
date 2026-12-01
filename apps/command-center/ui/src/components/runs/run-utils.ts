// Shared utilities for run components — status colors, duration formatting, flow labels
import type {
  ArtifactRef,
  FamilyChangeLedgerEntry,
  FamilyObservabilityArtifact,
  FlowType,
  Run,
  RunEngineState,
  RunFamilyReadinessSummary,
  RunListRow,
  RunProjectAnalyticsSummary,
  RunSelfLearningEligibilityState,
  RunStatus,
  RunStep,
  RunStepDisplayStatus,
  RunStepStatus,
  WorkerTerminalDisposition,
} from '@farmslot/protocol';
import {
  deriveRunLifecycleView,
  githubPullUrl,
  interactiveOperatorPacketArtifacts,
  isInternalRunArtifactPath,
  isPublishEvidenceArtifact,
  isRunArtifactImagePath,
  isTerminalRunStatus as protocolIsTerminalRunStatus,
  modeForFlow,
  parseGitHubRef,
  runStepExecutionMs,
  runStepQueuedMs,
  unavailableContributionLabel,
} from '@farmslot/protocol';
import { DEFAULT_REVIEW_DISPATCH_CATALOG } from '@farmslot/review-dispatch';
export { isCIWatchWorkerFixActive } from '@farmslot/review-dispatch';

import { flowColor as _flowColor, flowLabel as _flowLabel } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

export function formatCompletionPercent(percent: number): string {
  if (!Number.isFinite(percent)) return '0%';
  return `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
}

export function familyCompletionLabel(
  summary: Pick<RunFamilyReadinessSummary, 'completionState' | 'completionPercent'>,
): string {
  return `${summary.completionState} ${formatCompletionPercent(summary.completionPercent)}`;
}

export function familyCompletionColor(state: RunFamilyReadinessSummary['completionState']): string {
  switch (state) {
    case 'complete':
      return colors.statusOk;
    case 'active':
      return '#3b82f6';
    case 'mixed':
      return colors.statusWarn;
    case 'failed':
      return colors.statusFail;
    default:
      return colors.textMuted;
  }
}

export function eligibilityLabel(state: RunSelfLearningEligibilityState): string {
  switch (state) {
    case 'eligible':
      return 'learning eligible';
    case 'blocked':
      return 'learning blocked';
    case 'unknown':
      return 'learning unknown';
    default:
      return 'learning unknown';
  }
}

export function eligibilityColor(state: RunSelfLearningEligibilityState): string {
  switch (state) {
    case 'eligible':
      return colors.statusOk;
    case 'blocked':
      return colors.statusFail;
    case 'unknown':
      return colors.statusWarn;
    default:
      return colors.textMuted;
  }
}

export function summarizeEligibilityReasons(summary: RunFamilyReadinessSummary): string {
  const reasons = [...summary.eligibility.reasons, ...summary.eligibility.missingSignals];
  return reasons.length ? reasons.join(', ') : 'ready';
}

export function sortProjectAnalyticsForDisplay(
  projects: RunProjectAnalyticsSummary[],
): RunProjectAnalyticsSummary[] {
  return [...projects].sort(
    (a, b) => b.latestRunAt.localeCompare(a.latestRunAt) || a.project.localeCompare(b.project),
  );
}

export function stepStatusIcon(status: RunStepStatus): string {
  switch (status) {
    case 'done':
      return 'v';
    case 'running':
      return '*';
    case 'failed':
      return 'x';
    case 'skipped':
      return '-';
    case 'pending':
      return '.';
    default:
      return '?';
  }
}

export function stepStatusColor(status: RunStepDisplayStatus): string {
  switch (status) {
    case 'done':
      return colors.statusOk;
    case 'running':
      return '#3b82f6';
    case 'failed':
      return colors.statusFail;
    case 'blocked':
      return colors.statusWarn;
    case 'skipped':
      return colors.textMuted;
    case 'pending':
      return colors.textMuted;
    default:
      return colors.textMuted;
  }
}

export function runStatusColor(status: RunStatus | string): string {
  switch (status) {
    case 'created':
      return colors.textMuted;
    case 'grading':
    case 'writing-task':
    case 'slot-finding':
    case 'preparing':
    case 'dispatching':
      return '#3b82f6';
    case 'monitoring':
    case 'reviewing':
      return '#818cf8';
    case 'fixing':
    case 'review-failed':
    case 'reconciling': {
      const tone = deriveRunLifecycleView({ status }).tone;
      return {
        ok: colors.statusOk,
        fail: colors.statusFail,
        warn: colors.statusWarn,
        running: '#818cf8',
        muted: colors.textMuted,
      }[tone];
    }
    case 'completing':
    case 'ci-watching':
    case 'human-gating':
      return '#a78bfa';
    case 'done':
      return colors.statusOk;
    case 'failed':
      return colors.statusFail;
    case 'cancelled':
      return colors.statusWarn;
    case 'blocked':
    case 'paused':
      return colors.statusWarn;
    default:
      return colors.textMuted;
  }
}

export function dispositionLabel(
  disposition: WorkerTerminalDisposition | null | undefined,
): string {
  switch (disposition) {
    case 'already_fixed':
      return 'already fixed';
    case 'not_reproducible':
      return 'not reproducible';
    case 'fixed':
      return 'fixed';
    case 'blocked':
      return 'blocked disposition';
    case 'failed':
      return 'failed disposition';
    default:
      return '';
  }
}

export function dispositionColor(
  disposition: WorkerTerminalDisposition | null | undefined,
): string {
  switch (disposition) {
    case 'already_fixed':
    case 'not_reproducible':
      return colors.statusOk;
    case 'blocked':
      return colors.statusWarn;
    case 'failed':
      return colors.statusFail;
    default:
      return colors.textMuted;
  }
}

export function formatDuration(ms?: number): string {
  if (!ms) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

export function formatElapsed(startedAt?: string, nowMs = Date.now()): string {
  if (!startedAt) return '';
  const ms = nowMs - new Date(startedAt).getTime();
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** Pipeline node time: `q 2m 10s · 5m 12s` when the step queued, else its duration or elapsed time. */
export function stepNodeDurationLabel(run: Run, step: RunStep, nowMs = Date.now()): string {
  const queuedMs = runStepQueuedMs(step, nowMs);
  if (!queuedMs) {
    return step.durationMs
      ? formatDuration(step.durationMs)
      : step.startedAt
        ? formatElapsed(step.startedAt)
        : '';
  }
  const executionMs = runStepExecutionMs(run, step, nowMs);
  const execution = executionMs === undefined ? '' : ` · ${formatDuration(executionMs) || '0s'}`;
  return `q ${formatDuration(queuedMs)}${execution}`;
}

export function flowLabel(flow: FlowType): string {
  return _flowLabel(flow);
}

type EvalRunDisplayInput = Pick<Run, 'flowType' | 'lane' | 'ticketOrPr'> &
  Partial<Pick<Run, 'completionPolicy' | 'mode'>> & {
    engineState?: { evalExperiment?: RunEngineState['evalExperiment'] };
  };

/** Eval candidates are comparison-lane runs too, so every one also satisfies `isEvalRun`. */
export function isEvalCandidateRun(
  run: Pick<Run, 'lane' | 'ticketOrPr'> &
    Partial<Pick<Run, 'completionPolicy'>> & {
      engineState?: { evalExperiment?: RunEngineState['evalExperiment'] };
    },
): boolean {
  return (
    Boolean(run.engineState?.evalExperiment) ||
    (run.lane === 'comparison' && /^EVAL-/i.test(run.ticketOrPr))
  );
}

export function runDisplayLabel(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return 'EVAL';
  return flowLabel(run.flowType);
}

export function runModeLabel(run: Partial<Pick<Run, 'flowType' | 'mode'>>): string | null {
  return run.mode ?? null;
}

export function runModeDiffersFromDefault(run: Partial<Pick<Run, 'flowType' | 'mode'>>): boolean {
  if (!run.flowType || !run.mode || run.mode === 'validation') return false;
  return run.mode !== modeForFlow(run.flowType);
}

export function runChainedModeDrift(
  run: Partial<Pick<Run, 'flowType' | 'mode' | 'parentRunId' | 'lane'>>,
): boolean {
  if (
    run.lane === 'comparison' ||
    run.flowType === 'pr-complete' ||
    run.flowType === 'update-branch'
  )
    return false;
  return Boolean(run.parentRunId && runModeDiffersFromDefault(run));
}

export function runTemplateFileName(run: Pick<Run, 'steps'>): string | null {
  const outputs = run.steps.find((step) => step.name === 'write-task')?.outputs;
  const name = recordString(outputs, 'templateName')?.trim();
  return name || null;
}

/** Lowercase words of a runner, model id or lane tag: 'gpt-6-luna' is gpt, 6 and luna. */
function engineWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9.]+/u)
    .filter(Boolean);
}

// Effort and speed suffixes in model ids ('grok-4.7-high') name no engine.
const MODEL_QUALIFIERS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'fast']);

/** Words that name a runner or a model family, from the shared picker catalog. */
const ENGINE_NAME_WORDS: ReadonlySet<string> = new Set(
  DEFAULT_REVIEW_DISPATCH_CATALOG.runners
    .flatMap(({ id, models }) => [id, ...models.flatMap((model) => engineWords(model.id))])
    .filter((word) => /^[a-z]/u.test(word) && !MODEL_QUALIFIERS.has(word)),
);

const RUNNER_NAME_WORDS: ReadonlySet<string> = new Set(
  DEFAULT_REVIEW_DISPATCH_CATALOG.runners.map(({ id }) => id),
);

/**
 * Whether a lane tag names a runner or model other than the dispatched engine. A tag may
 * name the runner ('claude-opus') or only the model ('opus', 'grok', 'luna-6'); a tag that
 * names neither ('baseline') never warns. Version numbers are not compared.
 */
export function variantNamesOtherEngine(
  variant: string,
  engine: { runner: string | null; model: string | null },
): boolean {
  if (!engine.runner) return false;
  const dispatched = new Set([...engineWords(engine.runner), ...engineWords(engine.model ?? '')]);
  // With the model unknown, only a different runner name is a mismatch.
  const names = engine.model ? ENGINE_NAME_WORDS : RUNNER_NAME_WORDS;
  return engineWords(variant).some((word) => names.has(word) && !dispatched.has(word));
}

/** Resolved runner/model for display — metrics first, then find-slot step outputs. */
export function resolveRunEngine(run: Pick<Run, 'metrics' | 'steps'>): {
  runner: string | null;
  model: string | null;
} {
  const metricsRunner = run.metrics?.runner?.trim();
  const metricsModel = run.metrics?.model?.trim();
  if (metricsRunner && metricsModel) {
    return { runner: metricsRunner, model: metricsModel };
  }
  const findSlot = run.steps.find((step) => step.name === 'find-slot');
  const runner = metricsRunner || recordString(findSlot?.outputs, 'runner')?.trim() || null;
  const model = metricsModel || recordString(findSlot?.outputs, 'model')?.trim() || null;
  return { runner, model };
}

function hasStartedPostReviewStep(run: Pick<RunListRow, 'steps'>, reviewIdx: number): boolean {
  if (reviewIdx < 0) return false;
  return run.steps
    .slice(reviewIdx + 1)
    .some(
      (step) =>
        step.status === 'running' ||
        step.status === 'done' ||
        step.status === 'failed' ||
        Boolean(step.startedAt),
    );
}

/**
 * True when a run's failure belongs to the pipeline `review` step itself —
 * either the `review` step has `status === 'failed'`, or the run is held in
 * `review-failed` (for example after an invalid pipeline review artifact where
 * `orchestrator.ts` records `review` as `done` and skips later steps) with no
 * post-review step started or failed.
 */
export function isPipelineReviewStepFailure(run: Pick<RunListRow, 'status' | 'steps'>): boolean {
  const reviewIdx = run.steps.findIndex((step) => step.name === 'review');
  if (reviewIdx < 0) return false;
  const reviewStep = run.steps[reviewIdx]!;
  if (reviewStep.status === 'failed') {
    return run.status === 'review-failed' || isReviewStepOnlyFailure(run);
  }
  return (
    run.status === 'review-failed' &&
    reviewStep.status === 'done' &&
    !hasStartedPostReviewStep(run, reviewIdx)
  );
}

/**
 * True when `review-failed` occurred after the pipeline `review` step (e.g., at
 * the publication gate / human-gate) rather than inside the pipeline `review` step.
 */
export function isPublicationGateReviewFailure(run: Pick<RunListRow, 'status' | 'steps'>): boolean {
  return run.status === 'review-failed' && !isPipelineReviewStepFailure(run);
}

/**
 * True when only the review step failed after the implementation succeeded
 * (either held in `review-failed` or terminally `failed` on the `review` step).
 */
export function isReviewStepOnlyFailure(run: Pick<RunListRow, 'status' | 'steps'>): boolean {
  if (run.status === 'review-failed') return true;
  if (run.status !== 'failed') return false;
  const reviewIdx = run.steps.findIndex((step) => step.name === 'review');
  if (reviewIdx < 0 || run.steps[reviewIdx]?.status !== 'failed') return false;
  const priorSteps = run.steps.slice(0, reviewIdx);
  if (priorSteps.some((step) => step.status === 'failed')) return false;
  return priorSteps.some(
    (step) => (step.name === 'monitor' || step.name === 'dispatch') && step.status === 'done',
  );
}

/** Format a runner/model pair for display without dangling slashes. */
export function formatEngineIdentifier(engine: {
  runner: string | null;
  model: string | null;
}): string {
  const runner = engine.runner?.trim() ?? '';
  const model = engine.model?.trim() ?? '';
  if (runner && model) return `${runner}/${model}`;
  return runner || model;
}

function anyTimestampAtOrAfter(
  cutoff: string | null,
  timestamps: ReadonlyArray<string | null | undefined>,
): boolean {
  if (!cutoff) return true;
  return timestamps.some((value) => {
    const trimmed = value?.trim();
    return Boolean(trimmed && trimmed >= cutoff);
  });
}

/**
 * Resolve the reviewer runner/model for a run's failed review attempt, attributing
 * publication-gate failures to the gate reviewer and pipeline review failures to
 * the current failed pipeline attempt (never blaming the implementation worker or
 * a stale historical reviewer context from an earlier attempt).
 */
export function resolveReviewStepEngine(
  run: Pick<Run, 'steps' | 'agentContexts' | 'engineState'> & Partial<Pick<Run, 'status'>>,
): { runner: string | null; model: string | null } {
  const reviewContexts = (run.agentContexts ?? []).filter(
    (context) => context.role === 'review' && (context.runner?.trim() || context.model?.trim()),
  );
  const publishReviews = run.engineState?.publishGate?.reviews ?? [];

  if (run.status && isPublicationGateReviewFailure({ status: run.status, steps: run.steps })) {
    const reviewIdx = run.steps.findIndex((step) => step.name === 'review');
    const postReviewSteps = reviewIdx >= 0 ? run.steps.slice(reviewIdx + 1) : run.steps;
    const gateStep =
      [...postReviewSteps]
        .reverse()
        .find((step) => step.status === 'failed' || step.status === 'running') ??
      postReviewSteps.find((step) => step.name === 'human-gate');
    const gateCutoff =
      gateStep?.startedAt?.trim() ||
      (reviewIdx >= 0 ? run.steps[reviewIdx]?.completedAt?.trim() : null) ||
      null;

    const gateContexts = reviewContexts.filter((context) =>
      anyTimestampAtOrAfter(gateCutoff, [
        context.startedAt,
        context.updatedAt,
        context.completedAt,
        context.lastSignalAt,
      ]),
    );
    const failedGateContext =
      [...gateContexts]
        .reverse()
        .find((context) => context.status === 'failed' || context.status === 'blocked') ??
      gateContexts.at(-1);
    if (failedGateContext) {
      return {
        runner: failedGateContext.runner?.trim() || null,
        model: failedGateContext.model?.trim() || null,
      };
    }

    const gateReviews = publishReviews.filter((review) => {
      if (!(review.runner?.trim() || review.model?.trim())) return false;
      if (review.source && review.source !== 'human-gate') return false;
      const latestAttempt = review.attempts?.at(-1);
      return anyTimestampAtOrAfter(gateCutoff, [
        review.startedAt,
        review.completedAt,
        latestAttempt?.startedAt,
        latestAttempt?.completedAt,
      ]);
    });
    const failedGateReview =
      [...gateReviews].reverse().find((review) => review.verdict === 'failed') ??
      gateReviews.at(-1);
    if (failedGateReview) {
      return {
        runner: failedGateReview.runner?.trim() || null,
        model: failedGateReview.model?.trim() || null,
      };
    }

    const plannedGate = run.engineState?.publishGate?.reviewSequence?.find(
      (entry) => entry.runner?.trim() || entry.model?.trim(),
    );
    if (plannedGate) {
      return {
        runner: plannedGate.runner?.trim() || null,
        model: plannedGate.model?.trim() || null,
      };
    }
    return { runner: null, model: null };
  }

  const reviewStep = run.steps.find((step) => step.name === 'review');
  const stepStartedAt = reviewStep?.startedAt?.trim() || null;

  const outputRunner = recordString(reviewStep?.outputs, 'runner')?.trim() || null;
  const outputModel = recordString(reviewStep?.outputs, 'model')?.trim() || null;
  if (outputRunner || outputModel) {
    return { runner: outputRunner, model: outputModel };
  }

  const selection = isRecord(reviewStep?.inputs) ? reviewStep.inputs.reviewSelection : undefined;
  const selRunner = recordString(selection, 'runner')?.trim() || null;
  const selModel = recordString(selection, 'model')?.trim() || null;
  const activeContextId =
    recordString(reviewStep?.outputs, 'reviewerContextId')?.trim() ||
    recordString(reviewStep?.outputs, 'contextId')?.trim() ||
    recordString(reviewStep?.inputs, 'reviewerContextId')?.trim() ||
    recordString(reviewStep?.inputs, 'contextId')?.trim() ||
    null;

  const currentReviewContexts = reviewContexts.filter(
    (context) =>
      (activeContextId !== null && context.id === activeContextId) ||
      anyTimestampAtOrAfter(stepStartedAt, [
        context.startedAt,
        context.updatedAt,
        context.completedAt,
        context.lastSignalAt,
      ]),
  );
  const failedContext = [...currentReviewContexts]
    .reverse()
    .find((context) => context.status === 'failed' || context.status === 'blocked');
  const preferredContext = failedContext ?? currentReviewContexts.at(-1);

  if (selRunner || selModel) {
    // Prefer the failed review step's own recorded selection; only enrich a missing
    // model from a current-attempt context for the same runner.
    const matchingContextModel =
      !selModel &&
      selRunner &&
      preferredContext?.runner?.trim() === selRunner &&
      preferredContext.model?.trim()
        ? preferredContext.model.trim()
        : null;
    return { runner: selRunner, model: selModel || matchingContextModel };
  }

  if (preferredContext) {
    return {
      runner: preferredContext.runner?.trim() || null,
      model: preferredContext.model?.trim() || null,
    };
  }

  const latestReview = [...publishReviews]
    .reverse()
    .find(
      (review) =>
        (review.runner?.trim() || review.model?.trim()) &&
        anyTimestampAtOrAfter(stepStartedAt, [review.completedAt]),
    );
  if (latestReview) {
    return {
      runner: latestReview.runner?.trim() || null,
      model: latestReview.model?.trim() || null,
    };
  }

  const planned = run.engineState?.publishGate?.reviewSequence?.find(
    (entry) => entry.runner?.trim() || entry.model?.trim(),
  );
  if (planned) {
    return {
      runner: planned.runner?.trim() || null,
      model: planned.model?.trim() || null,
    };
  }

  const evalExperiment = run.engineState?.evalExperiment;
  if (evalExperiment?.reviewRunner?.trim() || evalExperiment?.reviewModel?.trim()) {
    return {
      runner: evalExperiment.reviewRunner?.trim() || null,
      model: evalExperiment.reviewModel?.trim() || null,
    };
  }

  return { runner: null, model: null };
}

export function runDisplayColor(run: EvalRunDisplayInput): string {
  return isEvalCandidateRun(run) ? colors.accent : flowColor(run.flowType);
}

export function runDisplayTitle(run: EvalRunDisplayInput): string {
  if (isEvalCandidateRun(run)) return 'Eval Candidate · dev carrier · artifact-only';
  if (run.flowType && run.mode) return `${run.flowType} · ${run.mode}`;
  return run.flowType;
}

export function flowColor(flow: FlowType): string {
  return _flowColor(flow);
}

export function familyLedgerTurnLabel(entry: FamilyChangeLedgerEntry): string {
  if (entry.flowType === 'review-pr') {
    if (entry.inputDiff?.available) return 'Reviewed PR input';
    if (entry.inputDiff) return 'Missing reviewed input';
    return 'Review turn';
  }
  if (entry.flowType === 'pr-complete')
    return entry.contributionDiff.available
      ? 'Follow-up code delta'
      : unavailableContributionLabel(entry);
  if (entry.contributionDiff.available) return 'Produced code delta';
  if (entry.changeKind === 'legacy') return 'Legacy diff';
  return unavailableContributionLabel(entry);
}

const PR_RECOMMENDATION_LABEL: Record<string, string> = {
  WORKING: 'In progress',
  NEEDS_ATTENTION: 'Needs attention',
  IN_REVIEW: 'In review',
  READY: 'Ready to merge',
  READY_TO_MERGE: 'Ready to merge',
  WAITING_FOR_MERGE: 'Waiting to merge',
  MERGED: 'Merged',
  CLOSED_WITHOUT_MERGE: 'Closed',
};

/**
 * Humanize a raw PR recommendation enum for display outside the PR dashboard,
 * e.g. the ci-watch banner on run-detail. Unknown values fall through so a
 * new recommendation doesn't silently render as blank.
 */
export function prRecommendationLabel(raw: string | null | undefined): string {
  if (!raw) return '';
  return PR_RECOMMENDATION_LABEL[raw] ?? raw;
}

export function elapsed(createdAt: string, completedAt?: string): string {
  const start = new Date(createdAt).getTime();
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  const ms = end - start;
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatCreatedAt(iso: string): string {
  const d = new Date(iso);
  const date = d.toLocaleDateString(undefined, { month: 'short', day: '2-digit' });
  const time = d.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `${date} ${time}`;
}

export function canCompareRuns(a: Run, b: Run): boolean {
  return a.familyId === b.familyId;
}

export function collectRunEvidenceArtifacts(run: Run): FamilyObservabilityArtifact[] {
  const seen = new Map<string, FamilyObservabilityArtifact>();
  const artifacts: FamilyObservabilityArtifact[] = [];
  const packageEvidence = latestPublishPackageEvidence(run);
  const packageEvidencePaths = new Set(packageEvidence.map((artifact) => artifact.path));

  const add = (artifact: FamilyObservabilityArtifact) => {
    const key = artifact.path;
    const existing = seen.get(key);
    if (existing) {
      existing.maxFps ??= artifact.maxFps;
      existing.timelinePath ??= artifact.timelinePath;
      existing.timelineUnavailableReason ??= artifact.timelineUnavailableReason;
      existing.sha256 ??= artifact.sha256;
      existing.sizeBytes ??= artifact.sizeBytes;
      return;
    }
    seen.set(key, artifact);
    artifacts.push(artifact);
  };

  for (const artifact of run.output?.artifactManifest ?? []) {
    if (isInternalRunArtifactPath(artifact.path)) continue;
    add({
      ...artifact,
      runId: run.id,
      familyId: run.familyId,
      stepName: 'monitor',
      source: 'artifact-manifest',
    });
  }

  for (const artifact of run.reviewResult?.artifactManifest ?? []) {
    add({
      ...artifact,
      runId: run.id,
      familyId: run.familyId,
      stepName: 'monitor',
      source: 'artifact-manifest',
    });
  }

  for (const artifact of packageEvidence) {
    add({
      runId: run.id,
      familyId: run.familyId,
      stepName: 'publish-gate',
      path: artifact.path,
      purpose: artifact.purpose,
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
      maxFps: artifact.maxFps,
      timelinePath: artifact.timelinePath,
      timelineUnavailableReason: artifact.timelineUnavailableReason,
      source: 'task-artifact',
    });
  }

  for (const step of run.steps) {
    const rawArtifacts = step.outputs?.artifacts;
    if (!Array.isArray(rawArtifacts)) continue;

    for (const raw of rawArtifacts) {
      const row = artifactRefFromUnknown(raw);
      if (!row) continue;
      const purpose =
        typeof row.purpose === 'string' && row.purpose.trim()
          ? row.purpose
          : purposeForArtifactPath(row.path);
      if (!isRunEvidenceArtifact({ path: row.path, purpose }, packageEvidencePaths)) continue;
      add({
        runId: run.id,
        familyId: run.familyId,
        stepName: step.name,
        path: row.path,
        purpose,
        sizeBytes: typeof row.sizeBytes === 'number' ? row.sizeBytes : undefined,
        sha256: typeof row.sha256 === 'string' ? row.sha256 : undefined,
        maxFps: row.maxFps,
        timelinePath: row.timelinePath,
        timelineUnavailableReason: row.timelineUnavailableReason,
        source: 'step-output',
      });
    }
  }

  return artifacts;
}

export function collectRunInteractivePacketArtifacts(run: Run): ArtifactRef[] {
  const artifacts: ArtifactRef[] = [];

  const add = (artifact: ArtifactRef) => {
    const existingIndex = artifacts.findIndex((candidate) => candidate.path === artifact.path);
    if (existingIndex >= 0) {
      const existing = artifacts[existingIndex];
      if (existing) artifacts[existingIndex] = mergeArtifactMetadata(existing, artifact);
      return;
    }
    artifacts.push(artifact);
  };

  for (const decision of run.decisions ?? []) {
    const payload = decision.payload;
    if (payload && 'artifactManifest' in payload) {
      for (const artifact of payload.artifactManifest ?? []) add(artifact);
    }
    if (payload?.kind === 'ready') {
      for (const artifact of payload.prPackage?.evidenceManifest ?? []) add(artifact);
    }
  }

  for (const step of run.steps ?? []) {
    const rawArtifacts = step.outputs?.artifacts;
    if (!Array.isArray(rawArtifacts)) continue;

    for (const raw of rawArtifacts) {
      const artifact = artifactRefFromUnknown(raw);
      if (artifact) add(artifact);
    }
  }

  return interactiveOperatorPacketArtifacts(artifacts);
}

function mergeArtifactMetadata(existing: ArtifactRef, incoming: ArtifactRef): ArtifactRef {
  const artifact: ArtifactRef = { ...existing };
  artifact.purpose = mergeArtifactString(existing.purpose, incoming.purpose);
  if (incoming.sizeBytes != null) artifact.sizeBytes = incoming.sizeBytes;
  if (incoming.sha256) artifact.sha256 = incoming.sha256;
  if (incoming.maxFps != null) artifact.maxFps = incoming.maxFps;
  if (incoming.timelinePath) artifact.timelinePath = incoming.timelinePath;
  if (incoming.timelineUnavailableReason)
    artifact.timelineUnavailableReason = incoming.timelineUnavailableReason;
  if (incoming.type) artifact.type = incoming.type;
  if (incoming.label) artifact.label = incoming.label;
  if (incoming.mimeType) artifact.mimeType = incoming.mimeType;
  return artifact;
}

function mergeArtifactString(existing: string, incoming: string): string {
  if (!incoming) return existing;
  if (!existing || incoming === 'interactive-packet') return incoming;
  return existing;
}

function latestPublishPackageEvidence(run: Run): ArtifactRef[] {
  const decisions = [...(run.decisions ?? [])].reverse();
  for (const decision of decisions) {
    const payload = decision.payload;
    const evidence = payload?.kind === 'ready' ? payload.prPackage?.evidenceManifest : undefined;
    if (Array.isArray(evidence) && evidence.length > 0) return evidence;
    const artifactManifest =
      payload && 'artifactManifest' in payload ? payload.artifactManifest : undefined;
    if (Array.isArray(artifactManifest) && artifactManifest.length > 0) {
      return artifactManifest.filter(isPublishEvidenceArtifact);
    }
  }
  return [];
}

function isRunEvidenceArtifact(
  artifact: Pick<ArtifactRef, 'path' | 'purpose'>,
  packageEvidencePaths: Set<string>,
): boolean {
  const normalizedPath = artifact.path.replace(/\\/g, '/');
  if (isInternalRunArtifactPath(normalizedPath)) return false;
  if (packageEvidencePaths.has(artifact.path)) return false;
  if (packageEvidencePaths.size > 0 && isPublishEvidenceArtifact(artifact)) return false;
  const basename = normalizedPath.split('/').pop()?.toLowerCase() ?? '';
  return (
    basename === 'report.md' ||
    basename === 'recipe-coverage.md' ||
    basename === 'recipe-quality.json' ||
    basename === 'evidence-manifest.json' ||
    isPublishEvidenceArtifact(artifact)
  );
}

function purposeForArtifactPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? path.toLowerCase();
  if (/\.(mp4|mov|webm)$/.test(name))
    return name.includes('before') ? 'video-before' : 'video-after';
  if (isRunArtifactImagePath(name))
    return name.includes('before') ? 'screenshot-before' : 'screenshot-after';
  if (name === 'report.md' || name.includes('report')) return 'report';
  if (name === 'recipe.json' || name.includes('recipe')) return 'recipe';
  if (name.includes('manifest')) return 'manifest';
  if (name.includes('log')) return 'log';
  return 'other';
}

function recordString(value: unknown, key: string): string | null {
  if (!isRecord(value)) return null;
  const property = value[key];
  return typeof property === 'string' ? property : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function artifactRefFromUnknown(value: unknown): ArtifactRef | null {
  if (!isRecord(value)) return null;
  const path = recordString(value, 'path')?.trim();
  if (!path) return null;
  const purpose = recordString(value, 'purpose')?.trim() || purposeForArtifactPath(path);
  const artifact: ArtifactRef = { path, purpose };
  const sizeBytes = value.sizeBytes;
  if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes)) artifact.sizeBytes = sizeBytes;
  const sha256 = recordString(value, 'sha256');
  if (sha256) artifact.sha256 = sha256;
  const type = recordString(value, 'type');
  if (type) artifact.type = type;
  const label = recordString(value, 'label');
  if (label) artifact.label = label;
  const mimeType = recordString(value, 'mimeType');
  if (mimeType) artifact.mimeType = mimeType;
  if (typeof value.timelinePath === 'string') artifact.timelinePath = value.timelinePath;
  if (typeof value.timelineUnavailableReason === 'string')
    artifact.timelineUnavailableReason = value.timelineUnavailableReason;
  const maxFps = value.maxFps;
  if (typeof maxFps === 'number' && Number.isFinite(maxFps)) artifact.maxFps = maxFps;
  return artifact;
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return protocolIsTerminalRunStatus(status);
}

export function routeForRun(run: Pick<Run, 'id'>): string {
  return `run/${run.id}`;
}

export interface GitHubPrLink {
  label: string;
  url: string;
  ref: string;
}

export function prLinkForRun(
  run: Pick<Run, 'flowType' | 'ticketOrPr' | 'ticketData' | 'links'>,
): GitHubPrLink | null {
  if (run.flowType !== 'review-pr') return null;

  const existingPrLink = run.links?.find(
    (link) => /^pr$/i.test(link.label) && /github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(link.url),
  );
  if (existingPrLink) {
    const match = existingPrLink.url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
    const ref = match ? `${match[1]}#${match[2]}` : existingPrLink.url;
    return { label: 'PR', url: existingPrLink.url, ref };
  }

  const parsed = parseGitHubRef(run.ticketOrPr) ?? parseGitHubRef(run.ticketData?.githubIssue);
  if (!parsed) return null;
  return {
    label: 'PR',
    url: githubPullUrl(parsed),
    ref: `${parsed.repo}#${parsed.number}`,
  };
}

function sortByCreatedAtDesc(runs: RunListRow[]): RunListRow[] {
  return [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function pickFamilyComparePair(runs: RunListRow[]): [RunListRow, RunListRow] | null {
  const comparisonRuns = sortByCreatedAtDesc(runs.filter((run) => run.lane === 'comparison'));
  if (comparisonRuns.length < 2) return null;

  const newest = comparisonRuns[0];
  const distinctVariantPeer = comparisonRuns.find(
    (run) => run.id !== newest.id && (run.variant ?? null) !== (newest.variant ?? null),
  );

  return distinctVariantPeer
    ? [newest, distinctVariantPeer]
    : [comparisonRuns[0], comparisonRuns[1]];
}

export function pickComparisonPartner(
  currentRun: RunListRow,
  runs: RunListRow[],
): RunListRow | null {
  if (currentRun.lane !== 'comparison') return null;
  const familyPair = pickFamilyComparePair([currentRun, ...runs]);
  if (!familyPair) return null;
  if (familyPair[0].id === currentRun.id) return familyPair[1];
  if (familyPair[1].id === currentRun.id) return familyPair[0];
  const fallback = sortByCreatedAtDesc(
    runs.filter(
      (run) =>
        run.id !== currentRun.id &&
        run.lane === 'comparison' &&
        run.familyId === currentRun.familyId,
    ),
  )[0];
  return fallback ?? null;
}

export function isSameFamilyComparisonPair(a: Run, b: Run): boolean {
  if (a.familyId !== b.familyId) return false;
  return a.lane === 'comparison' && b.lane === 'comparison';
}

export const GRADE_COLORS: Record<string, string> = {
  low: colors.statusOk,
  medium: colors.statusWarn,
  high: '#f97316',
  extreme: colors.statusFail,
};
