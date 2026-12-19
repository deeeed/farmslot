import {
  formatRunStatusLabel,
  isBlockedAtOpenHumanGate,
  QUEUED_FOR_SLOT_LABEL,
  type RunListRow,
  runSlotQueueWait,
  type RunStatus,
  type RunStep,
  type RunStepDisplayStatus,
  shouldAcceptTaskProgressUpdate,
  type TaskProgressResult,
  type TaskProgressStructured,
  type TaskProgressSummary,
  type TaskStepStatus,
} from '@farmslot/protocol';

import {
  runActivityStepStatus,
  type RunActivityView,
  runActivityView,
  runReviewActivityContext,
} from './run-activity.js';
import {
  runChecklistProgressSummary,
  runChecklistProgressTarget,
  type RunChecklistProgressView,
  runChecklistProgressView,
} from './run-checklist-progress.js';

export interface NativeRunStepItem {
  name: string;
  status: RunStepDisplayStatus;
  index: number;
  active: boolean;
  detail?: string;
}

export interface NativeRunChecklistItem {
  key: string;
  phase: string;
  index: number;
  name: string;
  status: TaskStepStatus;
  active: boolean;
  subtaskLabel?: string;
}

export interface NativeRunProgressTarget {
  key: string;
  params: {
    slotId: string;
    runId: string;
  };
}

export interface NativeRunProgressModel {
  runId: string;
  ticketOrPr: string;
  status: RunStatus;
  statusLabel: string;
  activeStepName: string | null;
  activeStepIndex: number | null;
  activeStepLabel: string;
  completedSteps: number;
  totalSteps: number;
  stepItems: NativeRunStepItem[];
  progressSummary: RunChecklistProgressView | null;
  checklistItems: NativeRunChecklistItem[];
}

export interface BuildNativeRunProgressOptions {
  includeItems?: boolean;
  stepLabelPrefix?: 'Step' | 'step';
}

/**
 * Derive the canonical `Methods.TASK_PROGRESS` query params and attempt identity key
 * for a linked run so Command Center and Companion share the exact same cache entries.
 */
export function nativeRunProgressQueryTarget(
  run: RunListRow | null | undefined,
): NativeRunProgressTarget | undefined {
  if (!run) return undefined;
  const activeTarget = runChecklistProgressTarget(run);
  if (activeTarget) return activeTarget;
  if (run.taskFile && (run.slotId || run.reviewWorkspace)) {
    return {
      key: JSON.stringify([
        run.id,
        run.slotId ?? run.reviewWorkspace?.workspaceId,
        run.activeTaskFile ?? run.taskFile,
      ]),
      params: { slotId: run.slotId ?? '', runId: run.id },
    };
  }
  return undefined;
}

function isTaskProgressTimingStale(
  attemptStartMs: number,
  timing: TaskProgressStructured['timing'],
): boolean {
  if (!Number.isFinite(attemptStartMs)) return false;
  const timingStartMs = Date.parse(timing?.startedAt ?? '');
  if (Number.isFinite(timingStartMs) && timingStartMs < attemptStartMs) return true;
  const timingEndMs = Date.parse(timing?.finishedAt ?? '');
  return Number.isFinite(timingEndMs) && timingEndMs <= attemptStartMs;
}

/**
 * Return `result.structured` only when the cached `task.progress` response belongs to
 * the run's current checklist target/attempt, rejecting stale checklists from prior
 * actors (e.g. `review` -> `review-fix`) or earlier attempts on the same slot.
 */
export function selectMatchingNativeTaskProgress(
  run: RunListRow | null | undefined,
  result: TaskProgressResult | null | undefined,
): TaskProgressStructured | null {
  if (!run || !result?.structured) return null;
  if (run.slotId && result.slotId && result.slotId !== run.slotId) return null;
  const updateKey = result.role ? { role: result.role } : { contextId: result.contextId };
  if (!shouldAcceptTaskProgressUpdate(run, updateKey)) return null;

  const activity = runActivityView(run);
  const actor = runReviewActivityContext(run);
  const expectedRole =
    activity?.kind === 'review' ? 'review' : activity?.kind === 'worker-fix' ? 'review-fix' : null;
  if (expectedRole && result.role && result.role !== expectedRole) return null;
  if (actor?.id && result.contextId && result.contextId !== actor.id) return null;

  const attemptStartMs = Date.parse(actor?.attemptStartedAt ?? activity?.startedAt ?? '');
  if (isTaskProgressTimingStale(attemptStartMs, result.structured.timing)) return null;
  return result.structured;
}

function resolveEffectiveRunActivity(run: RunListRow): RunActivityView | null {
  const rawActivity = runActivityView(run);
  if (!rawActivity) return null;
  const isIdleHumanGate =
    rawActivity.ownerStepName === 'human-gate' &&
    rawActivity.kind === 'step' &&
    (isBlockedAtOpenHumanGate(run) || run.status === 'human-gating');
  return isIdleHumanGate ? null : rawActivity;
}

function resolveRunStepDisplayStatuses(
  run: RunListRow,
  steps: readonly RunStep[],
  hasActivity: boolean,
): RunStepDisplayStatus[] {
  const isWaiting =
    run.status === 'blocked' ||
    run.status === 'needs-decision' ||
    run.status === 'human-gating' ||
    Boolean(run.waitingForOperator);
  return steps.map((step) => {
    const base = runActivityStepStatus(run, step);
    if (!hasActivity && base === 'running') {
      return isWaiting ? 'blocked' : 'pending';
    }
    return base;
  });
}

function flattenNativeChecklistItems(
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
): NativeRunChecklistItem[] {
  const items: NativeRunChecklistItem[] = [];
  if (!progress || !('phases' in progress)) return items;
  for (const phase of progress.phases) {
    for (const step of phase.steps) {
      const child = step.subtask ? runChecklistProgressSummary(step.subtask.progress) : null;
      items.push({
        key: `${phase.name}:${step.index}:${step.name}`,
        phase: phase.name,
        index: step.index,
        name: step.name,
        status: step.status,
        active: step.status === 'running',
        ...(child ? { subtaskLabel: `${child.counts} ${child.label}` } : {}),
      });
    }
  }
  return items;
}

function formatActiveStepLabel(params: {
  activeStep: RunStep | undefined;
  activeStepIndex: number | null;
  isRunning: boolean;
  totalSteps: number;
  completedSteps: number;
  statusLabel: string;
  prefix: 'Step' | 'step';
}): string {
  if (params.activeStep && params.activeStepIndex !== null) {
    const base = `${params.prefix} ${params.activeStepIndex}/${params.totalSteps}: ${params.activeStep.name}`;
    return params.isRunning ? base : `${base} (failed)`;
  }
  if (params.totalSteps > 0) {
    return `${params.statusLabel} · ${params.completedSteps}/${params.totalSteps} steps`;
  }
  return params.statusLabel;
}

/**
 * Pure projection of a linked run and its cached task progress into the inline
 * native-conversation run progress & checklist strip view model.
 */
export function buildNativeRunProgressModel(
  run: RunListRow | null | undefined,
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
  options?: BuildNativeRunProgressOptions,
): NativeRunProgressModel | null {
  if (!run) return null;
  const steps = run.steps ?? [];
  const totalSteps = steps.length;
  const completedSteps = steps.filter(
    (step) => step.status === 'done' || step.status === 'skipped',
  ).length;
  const statusLabel = runSlotQueueWait(run)
    ? QUEUED_FOR_SLOT_LABEL
    : formatRunStatusLabel(run.status);

  const activity = resolveEffectiveRunActivity(run);
  const displayStatuses = resolveRunStepDisplayStatuses(run, steps, activity !== null);
  const runningIndex = activity
    ? steps.findIndex(
        (step, index) =>
          step.name === activity.ownerStepName && displayStatuses[index] === 'running',
      )
    : -1;
  const failedIndex =
    runningIndex < 0 && run.status === 'failed'
      ? steps.findIndex((step) => step.status === 'failed')
      : -1;
  const activeIdx = runningIndex >= 0 ? runningIndex : failedIndex;
  const activeStep = activeIdx >= 0 ? steps[activeIdx] : undefined;
  const activeStepName = activeStep?.name ?? null;
  const activeStepIndex = activeIdx >= 0 ? activeIdx + 1 : null;

  const activeStepLabel = formatActiveStepLabel({
    activeStep,
    activeStepIndex,
    isRunning: runningIndex >= 0,
    totalSteps,
    completedSteps,
    statusLabel,
    prefix: options?.stepLabelPrefix ?? 'step',
  });

  const stepItems: NativeRunStepItem[] = steps.map((step, index) => ({
    name: step.name,
    status: displayStatuses[index],
    index: index + 1,
    active: index === runningIndex,
    ...(step.detail ? { detail: step.detail } : {}),
  }));

  const progressSummary =
    runChecklistProgressView(run, progress) ?? runChecklistProgressSummary(progress);
  const checklistItems =
    options?.includeItems === false ? [] : flattenNativeChecklistItems(progress);

  return {
    runId: run.id,
    ticketOrPr: run.ticketOrPr?.trim() || run.id,
    status: run.status,
    statusLabel,
    activeStepName,
    activeStepIndex,
    activeStepLabel,
    completedSteps,
    totalSteps,
    stepItems,
    progressSummary,
    checklistItems,
  };
}
