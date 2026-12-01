import { html, nothing, type TemplateResult } from 'lit';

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
  type RunChecklistProgressView,
  runChecklistProgressView,
  runReviewActivityContext,
} from '@farmslot/review-dispatch';

import '../runs/run-checklist-progress.js';

import type { NativeWorkerViewTarget } from './native-worker-target.js';

export interface NativeRunStepPill {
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

export interface NativeRunStripModel {
  runId: string;
  ticketOrPr: string;
  status: RunStatus;
  statusLabel: string;
  activeStepName: string | null;
  activeStepIndex: number | null;
  activeStepLabel: string;
  completedSteps: number;
  totalSteps: number;
  stepPills: NativeRunStepPill[];
  progressSummary: RunChecklistProgressView | null;
  checklistItems: NativeRunChecklistItem[];
}

export interface NativeRunProgressTarget {
  key: string;
  params: {
    slotId: string;
    runId: string;
  };
}

export interface NativeRunProgressStripRenderContext {
  run: RunListRow;
  model: NativeRunStripModel | null;
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined;
  stale?: boolean;
  progressError?: string;
  expanded: boolean;
  onToggle: () => void;
  onRetryProgress?: () => void;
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
  const mapped = RUN_STATUS_LABELS[status];
  if (mapped) return mapped;
  return status.replace(/-/g, ' ');
}

function stepMark(status: RunStepDisplayStatus | TaskStepStatus): string {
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

/**
 * Extract the linked `runId` when `<native-session-view>` is attached to a run worker.
 * Standalone chats and fixed-target Co-Pilot sessions return `undefined`.
 */
export function resolveNativeWorkerRunId(
  worker: Pick<NativeWorkerViewTarget, 'runId'> | null | undefined,
  options?: { fixedTarget?: boolean },
): string | undefined {
  if (options?.fixedTarget || !worker) return undefined;
  const runId = worker.runId?.trim();
  return runId ? runId : undefined;
}

/**
 * Derive the canonical `Methods.TASK_PROGRESS` query params and attempt identity key
 * for a linked run. Matches `run-detail` and `useRunChecklistProgress` so cache entries
 * are shared while still distinguishing attempt/actor transitions on the same slot.
 */
export function runProgressQueryTarget(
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

/**
 * Return `result.structured` only when the cached `task.progress` response belongs to
 * the run's current checklist target/attempt, rejecting stale checklists left over from
 * a prior actor (e.g. `review` -> `review-fix`) or an earlier attempt on the same slot.
 */
export function selectMatchingTaskProgress(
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
 * Build the pure view model for the inline run progress & checklist strip.
 * Pass `{ includeItems: false }` while collapsed to avoid flattening checklist rows on updates.
 */
export function buildNativeRunStripModel(
  run: RunListRow | null | undefined,
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
  options?: { includeItems?: boolean },
): NativeRunStripModel | null {
  if (!run) return null;
  const steps = run.steps ?? [];
  const totalSteps = steps.length;
  const completedSteps = steps.filter(
    (step) => step.status === 'done' || step.status === 'skipped',
  ).length;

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
  const activeStepName = activeStep?.name ?? null;
  const activeStepIndex = activeIdx >= 0 ? activeIdx + 1 : null;
  const statusLabel = formatRunStatusLabel(run.status);

  const activeStepLabel =
    activeStep && activeStepIndex !== null
      ? runningIndex >= 0
        ? `step ${activeStepIndex}/${totalSteps}: ${activeStep.name}`
        : `step ${activeStepIndex}/${totalSteps}: ${activeStep.name} (failed)`
      : totalSteps > 0
        ? `${statusLabel} · ${completedSteps}/${totalSteps} steps`
        : statusLabel;

  const stepPills: NativeRunStepPill[] = steps.map((step, index) => ({
    name: step.name,
    status: displayStatuses[index],
    index: index + 1,
    active: index === runningIndex,
    ...(step.detail ? { detail: step.detail } : {}),
  }));

  const progressSummary =
    runChecklistProgressView(run, progress) ?? runChecklistProgressSummary(progress);

  const checklistItems: NativeRunChecklistItem[] = [];
  if (options?.includeItems !== false && progress && 'phases' in progress) {
    for (const phase of progress.phases) {
      for (const step of phase.steps) {
        const child = step.subtask ? runChecklistProgressSummary(step.subtask.progress) : null;
        checklistItems.push({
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
    ticketOrPr: run.ticketOrPr?.trim() || run.id,
    status: run.status,
    statusLabel,
    activeStepName,
    activeStepIndex,
    activeStepLabel,
    completedSteps,
    totalSteps,
    stepPills,
    progressSummary,
    checklistItems,
  };
}

/**
 * Render the compact, collapsible inline run progress & checklist strip directly beneath
 * `<native-session-header>`, mounting the canonical `<run-checklist-progress>` component.
 */
export function renderNativeRunProgressStrip(
  ctx: NativeRunProgressStripRenderContext,
): TemplateResult | typeof nothing {
  const { model } = ctx;
  if (!model) return nothing;
  const summary = model.progressSummary;
  return html`
    <section
      class="run-progress-strip"
      data-testid="native-run-progress-strip"
      data-status=${model.status}
    >
      <button
        type="button"
        class="run-progress-toggle"
        data-testid="native-run-progress-toggle"
        aria-expanded=${ctx.expanded ? 'true' : 'false'}
        @click=${ctx.onToggle}
      >
        <span class="run-progress-chevron" aria-hidden="true">${ctx.expanded ? '▾' : '▸'}</span>
        <span class="run-badge" data-testid="native-run-progress-ticket">${model.ticketOrPr}</span>
        <span
          class="run-status-pill"
          data-status=${model.status}
          data-testid="native-run-progress-status"
          >${model.statusLabel}</span
        >
        <span class="run-active-step" data-testid="native-run-progress-step"
          >${model.activeStepLabel}</span
        >
        ${summary
          ? html`<span class="run-checklist-badge" data-testid="native-run-progress-checks"
              >${summary.counts} · ${summary.percent}%</span
            >`
          : nothing}
      </button>
      <run-checklist-progress
        .run=${ctx.run}
        .progress=${ctx.progress}
        .showSubtasks=${ctx.expanded}
        .stale=${Boolean(ctx.stale)}
        .error=${ctx.progressError}
        .retry=${ctx.onRetryProgress}
      ></run-checklist-progress>
      ${ctx.expanded
        ? html`<div class="run-progress-details" data-testid="native-run-progress-details">
            ${model.stepPills.length
              ? html`<ol class="run-step-pills" aria-label="Run steps">
                  ${model.stepPills.map(
                    (pill) => html`
                      <li
                        class="run-step-pill"
                        data-step-status=${pill.status}
                        ?data-active=${pill.active}
                        title=${pill.detail ?? pill.name}
                      >
                        <span aria-hidden="true">${stepMark(pill.status)}</span>
                        <span>${pill.name}</span>
                      </li>
                    `,
                  )}
                </ol>`
              : nothing}
            ${model.checklistItems.length
              ? html`<ul class="run-checklist-items" aria-label="Checklist items">
                  ${model.checklistItems.map(
                    (item) => html`
                      <li
                        class="run-checklist-item"
                        data-item-status=${item.status}
                        ?data-active=${item.active}
                      >
                        <span class="run-checklist-mark" aria-hidden="true"
                          >${stepMark(item.status)}</span
                        >
                        <span class="run-checklist-name">${item.name}</span>
                        ${item.subtaskLabel
                          ? html`<span class="run-checklist-subtask">↳ ${item.subtaskLabel}</span>`
                          : nothing}
                      </li>
                    `,
                  )}
                </ul>`
              : nothing}
          </div>`
        : nothing}
    </section>
  `;
}
