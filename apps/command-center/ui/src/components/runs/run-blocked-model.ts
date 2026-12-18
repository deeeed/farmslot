import {
  isBlockedAtOpenHumanGate,
  isSettledBlockedRun,
  resolveRunSlotId,
  type Run,
  type RunDecision,
  type RunListRow,
  type RunStatus,
  type RunStep,
  runStepDisplayStatus,
  type WorkerTerminalDisposition,
} from '@farmslot/protocol';
import { isComparisonReplayRun } from '@farmslot/review-dispatch';

import { colors } from '../../styles/theme-tokens.js';

import { isRecoverableBlockedWorkerRun } from './blocked-run-recovery-model.js';
import { dispositionColor, dispositionLabel, isReviewStepOnlyFailure } from './run-utils.js';

export interface RunDispositionBadge {
  label: string;
  color: string;
  title?: string;
}

export type DispositionBadgeInput = {
  status: RunStatus;
  metrics?: { disposition?: WorkerTerminalDisposition | null } | null;
  steps?: RunListRow['steps'];
};

const IMPL_FIXED_BADGE: RunDispositionBadge = {
  label: 'impl: fixed',
  color: colors.statusOk,
  title: 'Implementation worker finished with disposition: fixed',
};

const WORKER_LEFT_RUNNING_DECISION = 'engine_worker_left_running';

/**
 * Secondary disposition pill for headers, run-list rows, and family selectors.
 * Suppresses redundant `blocked`/`failed` disposition pills when the primary
 * status already communicates that state, while preserving distinct signals
 * such as completed implementation work (`impl: fixed`) or `already fixed`.
 */
export function resolveRunDispositionBadge(run: DispositionBadgeInput): RunDispositionBadge {
  const disposition = run.metrics?.disposition;
  if (!disposition) return { label: '', color: colors.textMuted };

  const reviewOnlyFailure =
    run.status === 'review-failed' ||
    (Array.isArray(run.steps) && isReviewStepOnlyFailure({ status: run.status, steps: run.steps }));

  if ((reviewOnlyFailure || run.status === 'blocked') && disposition === 'fixed') {
    return IMPL_FIXED_BADGE;
  }
  if (run.status === 'blocked' && disposition === 'blocked') {
    return { label: '', color: colors.textMuted };
  }
  if (run.status === 'failed' && disposition === 'failed') {
    return { label: '', color: colors.textMuted };
  }

  const label = dispositionLabel(disposition);
  if (!label) return { label: '', color: colors.textMuted };
  return {
    label,
    color: dispositionColor(disposition),
    title:
      disposition === 'blocked'
        ? 'Worker signaled blocked disposition'
        : disposition === 'failed'
          ? 'Worker signaled failed disposition'
          : undefined,
  };
}

export type BlockedRunKind =
  | 'artifact-only'
  | 'open-decision'
  | 'uncertain-delivery'
  | 'live-retained';

export interface BlockedRunExplanation {
  kind: BlockedRunKind;
  heading: string;
  badge: string;
  reason: string;
  nextStep: string;
  stoppedStepName: string | null;
  isArtifactOnly: boolean;
  hasRetainedEvidence: boolean;
}

function hasUncertainWorkerHold(run: Pick<Run, 'steps'>): boolean {
  return run.steps.some(
    (step) =>
      step.status === 'failed' &&
      Boolean(
        step.outputs?.promptDeliveryUncertain || step.outputs?.nativeWorkerOperationUncertain,
      ),
  );
}

function pendingWorkerLeftRunningDecision(run: Pick<Run, 'decisions'>): RunDecision | undefined {
  return run.decisions.find(
    (decision) => !decision.resolvedAt && decision.type === WORKER_LEFT_RUNNING_DECISION,
  );
}

/**
 * True for blocked runs (excluding open human gates) and `reconciling` runs
 * held on uncertain prompt delivery or a worker-left-running card.
 */
export function isBlockedRunCalloutEligible(
  run: Pick<Run, 'status' | 'steps' | 'decisions'>,
): boolean {
  if (run.status === 'reconciling') {
    return hasUncertainWorkerHold(run) || Boolean(pendingWorkerLeftRunningDecision(run));
  }
  return run.status === 'blocked' && !isBlockedAtOpenHumanGate(run);
}

function findStoppedBlockedStep(run: Run): RunStep | undefined {
  const blockedStep = run.steps.find((step) => runStepDisplayStatus(run, step) === 'blocked');
  if (blockedStep) return blockedStep;
  return [...run.steps].reverse().find((step) => step.status === 'failed');
}

function stepOutputReason(step: RunStep | undefined): string | undefined {
  const outputs = step?.outputs;
  if (!outputs || typeof outputs !== 'object') return undefined;
  const direct = outputs.reason;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const signal = outputs.workerSignal;
  if (signal && typeof signal === 'object') {
    const rec = signal as Record<string, unknown>;
    for (const key of ['reason', 'summary', 'message'] as const) {
      const value = rec[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return undefined;
}

function extractBlockedReason(
  run: Run,
  stoppedStep: RunStep | undefined,
  isArtifactOnly: boolean,
  hasRetainedEvidence: boolean,
): string {
  const fullError = run.error?.trim();
  if (fullError) return fullError;
  const pendingDecision = run.decisions.find((decision) => !decision.resolvedAt);
  if (pendingDecision?.title?.trim()) return pendingDecision.title.trim();
  const stepDetail = stoppedStep?.detail?.trim();
  if (stepDetail) return stepDetail;
  const outputReason = stepOutputReason(stoppedStep);
  if (outputReason) return outputReason;
  return isArtifactOnly && hasRetainedEvidence
    ? 'Worker stopped with a blocked signal after retaining local evidence.'
    : 'Worker signaled blocked with no recorded reason.';
}

interface ArtifactOnlyContext {
  isComparisonOrReplay: boolean;
  hasRetainedEvidence: boolean;
  captureError: string | null;
  settled: boolean;
  reason: string;
  stoppedStepName: string | null;
}

function buildArtifactOnlyExplanation(ctx: ArtifactOnlyContext): BlockedRunExplanation {
  const badge = ctx.isComparisonOrReplay ? 'comparison · artifact-only' : 'artifact-only';
  const archiveTail = ctx.settled ? ', or archive this run as blocked.' : '.';
  const cancelOrArchive = ctx.settled ? ', or cancel/archive this run.' : ', or cancel this run.';

  let heading: string;
  let nextStep: string;
  if (ctx.hasRetainedEvidence && ctx.captureError) {
    heading = 'Blocked with partial retained evidence';
    nextStep = ctx.isComparisonOrReplay
      ? `Artifact capture reported an error (${ctx.captureError}). Review the previously retained files in Results and actions, retry Sync artifacts, launch a comparison sibling to retry on another runner${archiveTail}`
      : `Artifact capture reported an error (${ctx.captureError}). Review the previously retained files in Results and actions, retry Sync artifacts, replay or resume on the retained slot${cancelOrArchive}`;
  } else if (ctx.hasRetainedEvidence) {
    heading = 'Blocked with retained evidence';
    nextStep = ctx.isComparisonOrReplay
      ? `No PR was published. Review the retained findings and coverage gaps in Results and actions below, launch a comparison sibling to retry on another runner${archiveTail}`
      : `Review the retained findings and coverage gaps in Results and actions below, replay or resume on the retained slot${cancelOrArchive}`;
  } else if (ctx.captureError) {
    heading = 'Blocked · artifact capture failed';
    nextStep = ctx.isComparisonOrReplay
      ? `No output files were retained because artifact capture failed (${ctx.captureError}). Retry Sync artifacts in Results and actions if the slot is still available, launch a comparison sibling to retry on another runner${archiveTail}`
      : `No output files were retained because artifact capture failed (${ctx.captureError}). Retry Sync artifacts in Results and actions, replay or resume on the retained slot${cancelOrArchive}`;
  } else {
    heading = ctx.isComparisonOrReplay ? 'Blocked comparison run' : 'Blocked artifact-only run';
    nextStep = ctx.isComparisonOrReplay
      ? `No PR was published and no output files were retained. Launch a comparison sibling to retry on another runner, cancel the run${archiveTail}`
      : `No output files were retained. Replay or resume on the retained slot${cancelOrArchive}`;
  }

  return {
    kind: 'artifact-only',
    heading,
    badge,
    reason: ctx.reason,
    nextStep,
    stoppedStepName: ctx.stoppedStepName,
    isArtifactOnly: true,
    hasRetainedEvidence: ctx.hasRetainedEvidence,
  };
}

function buildUncertainDeliveryExplanation(input: {
  run: Run;
  boundSlotId: string | null;
  workerLeftRunning: boolean;
  reason: string;
  stoppedStepName: string | null;
  isArtifactOnly: boolean;
  hasRetainedEvidence: boolean;
}): BlockedRunExplanation {
  const heading = input.workerLeftRunning
    ? 'Blocked · worker may still be running'
    : input.run.status === 'reconciling'
      ? 'Reconciling · worker state uncertain'
      : 'Blocked pending worker reconciliation';
  const nextStep = input.workerLeftRunning
    ? 'The worker may still be running, so the slot remains held (archiving is disabled). Check the terminal or runner session, then resolve the worker-left-running decision in Results and actions to replay the step or cancel the run.'
    : 'Prompt delivery or worker state is uncertain, so the slot and runner remain held (archiving is disabled). Check the terminal or runner session to verify whether the worker is running, then reconcile or cancel the run.';
  return {
    kind: 'uncertain-delivery',
    heading,
    badge: input.boundSlotId ? `Slot held (${input.boundSlotId})` : 'Slot held',
    reason: input.reason,
    nextStep,
    stoppedStepName: input.stoppedStepName,
    isArtifactOnly: input.isArtifactOnly,
    hasRetainedEvidence: input.hasRetainedEvidence,
  };
}

function buildLiveRetainedExplanation(input: {
  run: Run;
  boundSlotId: string | null;
  settled: boolean;
  reason: string;
  stoppedStepName: string | null;
  hasRetainedEvidence: boolean;
}): BlockedRunExplanation {
  const recoverable = isRecoverableBlockedWorkerRun(input.run);
  const cancelOrArchive = input.settled ? 'cancel/archive this run.' : 'cancel this run.';
  const nextStep =
    recoverable && input.boundSlotId
      ? `Resolve the blocker and replay the stopped step on the retained slot, use Worker recovery in Results and actions to resume, or ${cancelOrArchive}`
      : input.boundSlotId
        ? `Inspect the stopped step and retry via step replay on the retained slot, cancel to release the slot${input.settled ? ', or archive as blocked.' : '.'}`
        : `Inspect the stopped step, launch a comparison sibling or start a new run to retry${input.settled ? ', or archive this run as blocked.' : '.'}`;
  return {
    kind: 'live-retained',
    heading: input.stoppedStepName ? `Blocked at ${input.stoppedStepName}` : 'Run blocked',
    badge: input.boundSlotId ? `Slot retained (${input.boundSlotId})` : 'Stopped',
    reason: input.reason,
    nextStep,
    stoppedStepName: input.stoppedStepName,
    isArtifactOnly: false,
    hasRetainedEvidence: input.hasRetainedEvidence,
  };
}

/**
 * Operator-facing blocked explanation distinguishing uncertain-delivery holds,
 * pending decisions, artifact-only / comparison runs, and live retained-slot runs.
 */
export function deriveBlockedRunExplanation(
  run: Run,
  artifactCount: number,
): BlockedRunExplanation | null {
  if (!isBlockedRunCalloutEligible(run)) return null;

  const isComparisonOrReplay = isComparisonReplayRun(run);
  const isArtifactOnly = run.completionPolicy === 'artifact-only' || isComparisonOrReplay;
  const retainedOutputFiles = run.output?.artifactManifest?.length ?? 0;
  const captureError = run.output?.captureError?.trim() || null;
  const hasRetainedEvidence = captureError
    ? retainedOutputFiles > 0
    : retainedOutputFiles > 0 || artifactCount > 0;
  const stoppedStep = findStoppedBlockedStep(run);
  const stoppedStepName = stoppedStep?.name ?? null;
  const reason = extractBlockedReason(run, stoppedStep, isArtifactOnly, hasRetainedEvidence);
  const boundSlotId = resolveRunSlotId(run);
  const settled = isSettledBlockedRun(run);
  const workerLeftRunning = Boolean(pendingWorkerLeftRunningDecision(run));
  const hasPendingDecision = run.decisions.some((decision) => !decision.resolvedAt);
  const hasRunningStep = run.steps.some((step) => step.status === 'running');

  if (
    hasUncertainWorkerHold(run) ||
    workerLeftRunning ||
    (run.status === 'blocked' && !settled && !hasPendingDecision && !hasRunningStep)
  ) {
    return buildUncertainDeliveryExplanation({
      run,
      boundSlotId,
      workerLeftRunning,
      reason,
      stoppedStepName,
      isArtifactOnly,
      hasRetainedEvidence,
    });
  }

  if (hasPendingDecision) {
    return {
      kind: 'open-decision',
      heading: 'Blocked awaiting decision',
      badge: 'Action needed',
      reason,
      nextStep:
        'Resolve the pending decision in Results and actions below, or cancel the run to release its slot.',
      stoppedStepName,
      isArtifactOnly,
      hasRetainedEvidence,
    };
  }

  if (isArtifactOnly) {
    return buildArtifactOnlyExplanation({
      isComparisonOrReplay,
      hasRetainedEvidence,
      captureError,
      settled,
      reason,
      stoppedStepName,
    });
  }

  return buildLiveRetainedExplanation({
    run,
    boundSlotId,
    settled,
    reason,
    stoppedStepName,
    hasRetainedEvidence,
  });
}
