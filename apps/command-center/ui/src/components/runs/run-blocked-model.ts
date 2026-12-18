import {
  blockedRunReason,
  isBlockedAtOpenHumanGate,
  isSettledBlockedRun,
  resolveRunSlotId,
  type Run,
  type RunListRow,
  type RunStatus,
  type RunStep,
  runStepDisplayStatus,
  type WorkerTerminalDisposition,
} from '@farmslot/protocol';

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

/** True for blocked runs that need blocked-severity explanation (excludes open human gates). */
export function isBlockedRunCalloutEligible(run: Pick<Run, 'status' | 'decisions'>): boolean {
  return run.status === 'blocked' && !isBlockedAtOpenHumanGate(run);
}

function isArtifactOnlyBlockedRun(run: Run): boolean {
  return (
    run.completionPolicy === 'artifact-only' ||
    run.lane === 'comparison' ||
    Boolean(run.startRef) ||
    Boolean(run.engineState?.evalExperiment)
  );
}

function findStoppedBlockedStep(run: Run): RunStep | undefined {
  return run.steps.find((step) => runStepDisplayStatus(run, step) === 'blocked');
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
  const oneLine = blockedRunReason(run.error);
  if (oneLine) return oneLine;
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

/**
 * Operator-facing blocked explanation distinguishing artifact-only / comparison runs
 * with retained local evidence from live/retained runs awaiting operator action.
 */
export function deriveBlockedRunExplanation(
  run: Run,
  artifactCount: number,
): BlockedRunExplanation | null {
  if (!isBlockedRunCalloutEligible(run)) return null;

  const isComparisonOrReplay =
    run.lane === 'comparison' || Boolean(run.startRef) || Boolean(run.engineState?.evalExperiment);
  const isArtifactOnly = isArtifactOnlyBlockedRun(run);
  const hasRetainedEvidence = Boolean(
    run.output?.workerFinished || run.output?.reportPath || artifactCount > 0,
  );
  const stoppedStep = findStoppedBlockedStep(run);
  const stoppedStepName = stoppedStep?.name ?? null;
  const reason = extractBlockedReason(run, stoppedStep, isArtifactOnly, hasRetainedEvidence);
  const hasPendingDecision = run.decisions.some((decision) => !decision.resolvedAt);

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
    return {
      kind: 'artifact-only',
      heading: hasRetainedEvidence
        ? 'Blocked with retained evidence'
        : isComparisonOrReplay
          ? 'Blocked comparison run'
          : 'Blocked artifact-only run',
      badge: isComparisonOrReplay ? 'comparison · artifact-only' : 'artifact-only',
      reason,
      nextStep: hasRetainedEvidence
        ? 'No PR was published. Review the retained findings and coverage gaps in Results and actions below, launch a comparison sibling to retry on another runner, or archive this run as blocked.'
        : 'No PR was published and no evidence files were retained. Launch a comparison sibling to retry on another runner, cancel the run, or archive it as blocked.',
      stoppedStepName,
      isArtifactOnly,
      hasRetainedEvidence,
    };
  }

  const boundSlotId = resolveRunSlotId(run);
  const settled = isSettledBlockedRun(run);
  const hasRunningStep = run.steps.some((step) => step.status === 'running');

  if (!settled && !hasRunningStep) {
    return {
      kind: 'uncertain-delivery',
      heading: 'Blocked pending worker reconciliation',
      badge: boundSlotId ? `Slot held (${boundSlotId})` : 'Slot held',
      reason,
      nextStep:
        'Prompt delivery or worker state is uncertain, so the slot remains held. Check the terminal or runner session to verify whether the worker is running, then reconcile or cancel the run.',
      stoppedStepName,
      isArtifactOnly,
      hasRetainedEvidence,
    };
  }

  const recoverable = isRecoverableBlockedWorkerRun(run);
  return {
    kind: 'live-retained',
    heading: stoppedStepName ? `Blocked at ${stoppedStepName}` : 'Run blocked',
    badge: boundSlotId ? `Slot retained (${boundSlotId})` : 'Stopped',
    reason,
    nextStep:
      recoverable && boundSlotId
        ? 'Resolve the blocker and replay the stopped step on the retained slot, use Worker recovery in Results and actions to resume, or cancel/archive this run.'
        : boundSlotId
          ? 'Inspect the stopped step and retry via step replay on the retained slot, cancel to release the slot, or archive as blocked.'
          : 'Inspect the stopped step, launch a comparison sibling or start a new run to retry, or archive this run as blocked.',
    stoppedStepName,
    isArtifactOnly,
    hasRetainedEvidence,
  };
}
