import { html, nothing, type TemplateResult } from 'lit';

import type {
  RunListRow,
  RunStatus,
  RunStep,
  TaskProgressStructured,
  TaskProgressSummary,
  TaskStepStatus,
} from '@farmslot/protocol';
import {
  runActivityView,
  runChecklistProgressSummary,
  runChecklistProgressTarget,
  type RunChecklistProgressView,
  runChecklistProgressView,
} from '@farmslot/review-dispatch';

import '../runs/run-checklist-progress.js';

import type { NativeWorkerViewTarget } from './native-worker-target.js';

export interface NativeRunStepPill {
  name: string;
  status: RunStep['status'];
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
  slotId: string;
  runId: string;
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

function stepMark(status: RunStep['status'] | TaskStepStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'running':
      return '●';
    case 'failed':
      return '✕';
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
 * Derive the canonical `Methods.TASK_PROGRESS` query params for a linked run.
 * Matches `run-detail` and `useRunChecklistProgress` so cache entries are shared.
 */
export function runProgressQueryTarget(
  run: RunListRow | null | undefined,
): NativeRunProgressTarget | undefined {
  if (!run) return undefined;
  const activeTarget = runChecklistProgressTarget(run);
  if (activeTarget) return activeTarget.params;
  if (run.taskFile && (run.slotId || run.reviewWorkspace)) {
    return { slotId: run.slotId ?? '', runId: run.id };
  }
  return undefined;
}

/**
 * Build the pure view model for the inline run progress & checklist strip.
 */
export function buildNativeRunStripModel(
  run: RunListRow | null | undefined,
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
): NativeRunStripModel | null {
  if (!run) return null;
  const steps = run.steps ?? [];
  const totalSteps = steps.length;
  const completedSteps = steps.filter(
    (step) => step.status === 'done' || step.status === 'skipped',
  ).length;

  const activity = runActivityView(run);
  const runningIndex = (() => {
    if (activity?.ownerStepName) {
      const idx = steps.findIndex(
        (step) => step.name === activity.ownerStepName && step.status === 'running',
      );
      if (idx >= 0) return idx;
    }
    return steps.findIndex((step) => step.status === 'running');
  })();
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
        ? `${completedSteps}/${totalSteps} steps`
        : statusLabel;

  const stepPills: NativeRunStepPill[] = steps.map((step, index) => ({
    name: step.name,
    status: step.status,
    index: index + 1,
    active: index === activeIdx,
    ...(step.detail ? { detail: step.detail } : {}),
  }));

  const progressSummary =
    runChecklistProgressView(run, progress) ?? runChecklistProgressSummary(progress);

  const checklistItems: NativeRunChecklistItem[] = [];
  if (progress && 'phases' in progress) {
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
                    (pill) =>
                      html`<li
                        class="run-step-pill"
                        data-step-status=${pill.status}
                        ?data-active=${pill.active}
                        title=${pill.detail ?? pill.name}
                      >
                        <span aria-hidden="true">${stepMark(pill.status)}</span>
                        <span>${pill.name}</span>
                      </li>`,
                  )}
                </ol>`
              : nothing}
            ${model.checklistItems.length
              ? html`<ul class="run-checklist-items" aria-label="Checklist items">
                  ${model.checklistItems.map(
                    (item) =>
                      html`<li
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
                      </li>`,
                  )}
                </ul>`
              : nothing}
          </div>`
        : nothing}
    </section>
  `;
}
