import {
  deriveRunLifecycleView,
  type GateDecisionFields,
  isTerminalRunStatus,
  type Run,
  runDisplayStatus,
  type RunLifecycleView,
  type RunStatus,
  type RunStepDisplayStatus,
} from '@farmslot/protocol';
import { recoveredReviewFailureColor } from '@farmslot/review-dispatch';
import { colors } from '@farmslot/theme';

export const RUN_STATUS_IN_PROGRESS_BLUE = '#3b82f6';
export const RUN_STATUS_ACTIVE_INDIGO = '#818cf8';
export const RUN_STATUS_GATE_VIOLET = '#a78bfa';

export type RunStatusBadgeInput = Pick<Run, 'status'> &
  Partial<Pick<Run, 'prWork' | 'reviewPublication' | 'error' | 'waitingForOperator'>> & {
    decisions?: readonly GateDecisionFields[];
  };

function toneToColor(tone: RunLifecycleView['tone'], status: RunStatus | string): string {
  switch (tone) {
    case 'ok':
      return colors.statusOk;
    case 'fail':
      return status === 'failed' ? colors.statusFail : colors.statusWarn;
    case 'warn':
      return colors.statusWarn;
    case 'running':
      return RUN_STATUS_ACTIVE_INDIGO;
    case 'muted':
    default:
      return colors.textMuted;
  }
}

/**
 * Status badge color matching Command Center (`runStatusColor` + `deriveRunLifecycleView`).
 * Red (`colors.statusFail`) is reserved exclusively for terminally failed runs (`status === 'failed'`).
 * Active review-loop states render as in-progress indigo/blue or amber (`review-failed`, `reconciling`).
 */
export function companionRunStatusColor(input: RunStatus | RunStatusBadgeInput | string): string {
  const status = typeof input === 'string' ? input : input.status;
  const lifecycle =
    typeof input === 'string'
      ? deriveRunLifecycleView({ status: input as RunStatus })
      : deriveRunLifecycleView(input);

  // Finished review still publishing to PR reads as in-progress, not done green.
  if (status === 'done' && lifecycle.tone === 'running') {
    return RUN_STATUS_ACTIVE_INDIGO;
  }

  switch (status) {
    case 'created':
      return colors.textMuted;
    case 'grading':
    case 'writing-task':
    case 'slot-finding':
    case 'preparing':
    case 'dispatching':
      return RUN_STATUS_IN_PROGRESS_BLUE;
    case 'monitoring':
    case 'reviewing':
    case 'fixing':
      return RUN_STATUS_ACTIVE_INDIGO;
    case 'completing':
    case 'ci-watching':
    case 'human-gating':
      return RUN_STATUS_GATE_VIOLET;
    case 'review-failed':
    case 'reconciling':
    case 'needs-decision':
    case 'blocked':
    case 'paused':
    case 'cancelled':
      return colors.statusWarn;
    case 'done':
      return colors.statusOk;
    case 'failed':
      return colors.statusFail;
    default:
      return toneToColor(lifecycle.tone, status);
  }
}

/** Status badge label matching Command Center (`runDisplayStatus`). */
export function companionRunStatusLabel(run: RunStatusBadgeInput): string {
  return runDisplayStatus(run);
}

/**
 * Step segment color in RunPipelineMini / RunPipelineFull.
 * A failed step inside an active/review-loop run renders as recoverable amber (`colors.statusWarn`),
 * never terminal red; red is reserved for runs whose status is genuinely `'failed'`.
 */
export function companionPipelineStepColor(
  runStatus: RunStatus | string,
  displayStatus: RunStepDisplayStatus,
  recoveredReason?: string,
): string {
  if (recoveredReason) return recoveredReviewFailureColor;
  switch (displayStatus) {
    case 'done':
      return colors.statusOk;
    case 'running':
      return RUN_STATUS_IN_PROGRESS_BLUE;
    case 'blocked':
      return colors.statusWarn;
    case 'failed':
      return runStatus === 'failed' ? colors.statusFail : colors.statusWarn;
    case 'skipped':
    case 'pending':
    default:
      return colors.textMuted;
  }
}

export interface RunPipelineSummaryInput {
  run: RunStatusBadgeInput;
  activityLabel?: string;
  activeDuration?: string | null;
  allDone: boolean;
  blocked: boolean;
  activeStepLabel?: string;
}

export interface RunPipelineSummaryDisplay {
  label: string;
  color: string;
}

/**
 * Derives the mini-pipeline summary label and color with Command Center parity.
 * Guarantees active review-loop states (`review-failed`, `reviewing`, `fixing`, `reconciling`,
 * `human-gating`, `needs-decision`, `monitoring`) never fall through to red `"FAILED"`.
 */
export function resolveRunPipelineSummaryDisplay(
  input: RunPipelineSummaryInput,
): RunPipelineSummaryDisplay {
  const { run, activityLabel, activeDuration, allDone, blocked, activeStepLabel } = input;

  if (run.status === 'cancelled') {
    return { label: 'cancelled', color: colors.statusWarn };
  }

  // Short-circuit before deriving lifecycle state so 1s duration ticks don't rescan decision history.
  if (activityLabel) {
    return {
      label: activeDuration ? `${activityLabel} · ${activeDuration}` : activityLabel,
      color: colors.textMuted,
    };
  }

  const lifecycle = deriveRunLifecycleView(run);

  if (lifecycle.activityLabel) {
    return {
      label: lifecycle.activityLabel,
      color: toneToColor(lifecycle.tone, run.status),
    };
  }

  if (run.status === 'failed') {
    return { label: 'failed', color: colors.statusFail };
  }

  if (allDone) {
    return { label: 'done', color: colors.statusOk };
  }

  if (blocked) {
    return { label: lifecycle.label, color: colors.statusWarn };
  }

  if (activeStepLabel) {
    return { label: activeStepLabel, color: colors.textMuted };
  }

  if (!isTerminalRunStatus(run.status)) {
    return {
      label: lifecycle.label,
      color: companionRunStatusColor(run),
    };
  }

  return { label: lifecycle.label, color: colors.textMuted };
}

/** The step a pipeline is about now: blocked, running or failed, else the next one, else the last. */
export function pipelineFocusIndex(statuses: readonly RunStepDisplayStatus[]): number {
  for (const status of ['blocked', 'running', 'failed', 'pending'] as const) {
    const index = statuses.indexOf(status);
    if (index >= 0) return index;
  }
  return statuses.length - 1;
}

/** How far a pipeline scrolls sideways to center a step, within what its content allows. */
export function pipelineFocusOffset(
  step: { x: number; width: number },
  viewport: number,
  content: number,
): number {
  const centered = step.x + step.width / 2 - viewport / 2;
  return Math.max(0, Math.min(centered, content - viewport));
}
