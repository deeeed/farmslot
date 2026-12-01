import {
  isBlockedAtOpenHumanGate,
  type RunListRow,
  type RunStatus,
  type RunStepDisplayStatus,
  shouldAcceptTaskProgressUpdate,
  type TaskProgressResult,
  type TaskProgressStructured,
  type TaskProgressSummary,
  type TaskStepStatus,
} from '@farmslot/protocol';
import {
  runActivityStepStatus,
  runActivityView,
  runChecklistProgressSummary,
  runChecklistProgressTarget,
  runChecklistProgressView,
  runReviewActivityContext,
} from '@farmslot/review-dispatch';

export interface CompanionNativeRunStepItem {
  name: string;
  status: RunStepDisplayStatus;
  index: number;
  active: boolean;
  detail?: string;
}

export interface CompanionNativeChecklistItem {
  key: string;
  phase: string;
  index: number;
  name: string;
  status: TaskStepStatus;
  active: boolean;
  subtaskLabel?: string;
}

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

export interface CompanionRunProgressTarget {
  key: string;
  params: {
    slotId: string;
    runId: string;
  };
}

const RUN_STATUS_LABELS: Partial<Record<RunStatus, string>> = {
  created: 'Created',
  grading: 'Grading',
  'writing-task': 'Writing task',
  'slot-finding': 'Finding slot',
  preparing: 'Preparing',
  dispatching: 'Dispatching',
  monitoring: 'Monitoring',
  reviewing: 'Reviewing',
  fixing: 'Fixing',
  'review-failed': 'Review failed',
  reconciling: 'Reconciling',
  completing: 'Completing',
  'human-gating': 'Awaiting review',
  'needs-decision': 'Needs decision',
  'ci-watching': 'CI watch',
  paused: 'Paused',
  blocked: 'Blocked',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function formatRunStatusLabel(status: RunStatus): string {
  return RUN_STATUS_LABELS[status] ?? status.replace(/-/g, ' ');
}

/**
 * Derive canonical `Methods.TASK_PROGRESS` query params and attempt identity key
 * for a linked farm run so Companion shares the exact same resource-cache entry
 * with Run Detail and list rows while distinguishing attempt/actor transitions.
 */
export function companionRunProgressTarget(
  run: RunListRow | null | undefined,
): CompanionRunProgressTarget | undefined {
  if (!run) return undefined;
  const active = runChecklistProgressTarget(run);
  if (active) return active;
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

/**
 * Return `result.structured` only when the cached `task.progress` response matches
 * the run's current checklist target/attempt, rejecting stale checklists from prior
 * roles (e.g. `review` -> `review-fix`) or earlier attempts on the same slot.
 */
export function selectMatchingCompanionTaskProgress(
  run: RunListRow | null | undefined,
  result: TaskProgressResult | null | undefined,
): TaskProgressStructured | null {
  if (!run || !result?.structured) return null;
  if (run.slotId && result.slotId && result.slotId !== run.slotId) return null;
  if (
    !shouldAcceptTaskProgressUpdate(
      run,
      result.role ? { role: result.role } : { contextId: result.contextId },
    )
  ) {
    return null;
  }
  const activity = runActivityView(run);
  const actor = runReviewActivityContext(run);
  const expectedRole =
    activity?.kind === 'review' ? 'review' : activity?.kind === 'worker-fix' ? 'review-fix' : null;
  if (expectedRole && result.role && result.role !== expectedRole) return null;
  if (actor?.id && result.contextId && result.contextId !== actor.id) return null;

  const attemptStartMs = Date.parse(actor?.attemptStartedAt ?? activity?.startedAt ?? '');
  if (Number.isFinite(attemptStartMs)) {
    const timingStartMs = Date.parse(result.structured.timing?.startedAt ?? '');
    if (Number.isFinite(timingStartMs) && timingStartMs < attemptStartMs) return null;
    const timingEndMs = Date.parse(result.structured.timing?.finishedAt ?? '');
    if (Number.isFinite(timingEndMs) && timingEndMs <= attemptStartMs) return null;
  }
  return result.structured;
}

/**
 * Pure projection of a linked run and its cached task progress into the compact
 * Companion native-conversation run progress strip view model.
 */
export function buildCompanionNativeRunProgress(
  run: RunListRow | null | undefined,
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
): CompanionNativeRunProgress | null {
  if (!run) return null;
  const steps = run.steps ?? [];
  const totalSteps = steps.length;
  const completedSteps = steps.filter(
    (step) => step.status === 'done' || step.status === 'skipped',
  ).length;
  const statusLabel = formatRunStatusLabel(run.status);

  const rawActivity = runActivityView(run);
  const activity =
    rawActivity &&
    !(
      rawActivity.ownerStepName === 'human-gate' &&
      rawActivity.kind === 'step' &&
      (isBlockedAtOpenHumanGate(run) || run.status === 'human-gating')
    )
      ? rawActivity
      : null;

  const displayStatuses: RunStepDisplayStatus[] = steps.map((step) => {
    const base = runActivityStepStatus(run, step);
    if (!activity && base === 'running') {
      return run.status === 'blocked' ||
        run.status === 'needs-decision' ||
        run.status === 'human-gating' ||
        run.waitingForOperator
        ? 'blocked'
        : 'pending';
    }
    return base;
  });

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

  const activeStepLabel = activeStep
    ? runningIndex >= 0
      ? `Step ${activeIdx + 1}/${totalSteps}: ${activeStep.name}`
      : `Step ${activeIdx + 1}/${totalSteps}: ${activeStep.name} (failed)`
    : totalSteps > 0
      ? `${statusLabel} · ${completedSteps}/${totalSteps} steps`
      : statusLabel;

  const stepProgressLabel = totalSteps > 0 ? `${completedSteps}/${totalSteps} steps` : statusLabel;

  const stepItems: CompanionNativeRunStepItem[] = steps.map((step, index) => ({
    name: step.name,
    status: displayStatuses[index],
    index: index + 1,
    active: index === runningIndex,
    ...(step.detail ? { detail: step.detail } : {}),
  }));

  const summary = runChecklistProgressView(run, progress) ?? runChecklistProgressSummary(progress);
  const checklistLabel = summary
    ? `${summary.completed}/${summary.total} checks · ${summary.percent}%`
    : null;
  const checklistPercent = summary ? summary.percent : null;
  const checklistCurrentItem = summary ? summary.label : null;

  const items: CompanionNativeChecklistItem[] = [];
  if (progress && 'phases' in progress) {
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
  }

  return {
    runId: run.id,
    title: run.ticketOrPr?.trim() || run.id,
    status: run.status,
    statusLabel,
    activeStepLabel,
    stepProgressLabel,
    checklistLabel,
    checklistPercent,
    checklistCurrentItem,
    steps: stepItems,
    items,
  };
}

/** Symbol prefix for run step and checklist item statuses in Companion strip rows. */
export function runStepStatusMark(status: RunStepDisplayStatus | TaskStepStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'running':
      return '●';
    case 'failed':
      return '✕';
    case 'blocked':
      return '!';
    case 'skipped':
      return '–';
    default:
      return '○';
  }
}
