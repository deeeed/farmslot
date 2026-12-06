import {
  type RunListRow,
  type RunStatus,
  runStepStatusMark,
  type TaskProgressStructured,
  type TaskProgressSummary,
} from '@farmslot/protocol';
import {
  buildNativeRunProgressModel,
  type NativeRunChecklistItem,
  nativeRunProgressQueryTarget,
  type NativeRunProgressTarget,
  type NativeRunStepItem,
  selectMatchingNativeTaskProgress,
} from '@farmslot/review-dispatch';

export type CompanionNativeRunStepItem = NativeRunStepItem;
export type CompanionNativeChecklistItem = NativeRunChecklistItem;
export type CompanionRunProgressTarget = NativeRunProgressTarget;

export interface CompanionNativeRunProgress {
  runId: string;
  title: string;
  status: RunStatus;
  statusLabel: string;
  activeStepLabel: string;
  stepProgressLabel: string;
  checklistLabel: string | null;
  checklistPercent: number | null;
  checklistCurrentItem: string | null;
  steps: CompanionNativeRunStepItem[];
  items: CompanionNativeChecklistItem[];
}

/**
 * Derive canonical `Methods.TASK_PROGRESS` query params and attempt identity key
 * for a linked farm run so Companion shares the exact same resource-cache entry
 * with Run Detail and list rows while distinguishing attempt/actor transitions.
 */
export const companionRunProgressTarget = nativeRunProgressQueryTarget;

/**
 * Return `result.structured` only when the cached `task.progress` response matches
 * the run's current checklist target/attempt, rejecting stale checklists from prior
 * roles (e.g. `review` -> `review-fix`) or earlier attempts on the same slot.
 */
export const selectMatchingCompanionTaskProgress = selectMatchingNativeTaskProgress;

/**
 * Pure projection of a linked run and its cached task progress into the compact
 * Companion native-conversation run progress strip view model.
 */
export function buildCompanionNativeRunProgress(
  run: RunListRow | null | undefined,
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
): CompanionNativeRunProgress | null {
  const model = buildNativeRunProgressModel(run, progress, { stepLabelPrefix: 'Step' });
  if (!model) return null;

  const summary = model.progressSummary;
  const stepProgressLabel =
    model.totalSteps > 0 ? `${model.completedSteps}/${model.totalSteps} steps` : model.statusLabel;

  return {
    runId: model.runId,
    title: model.ticketOrPr,
    status: model.status,
    statusLabel: model.statusLabel,
    activeStepLabel: model.activeStepLabel,
    stepProgressLabel,
    checklistLabel: summary
      ? `${summary.completed}/${summary.total} checks · ${summary.percent}%`
      : null,
    checklistPercent: summary ? summary.percent : null,
    checklistCurrentItem: summary ? summary.label : null,
    steps: model.stepItems,
    items: model.checklistItems,
  };
}

/** Symbol prefix for run step and checklist item statuses in Companion strip rows. */
export { runStepStatusMark };
