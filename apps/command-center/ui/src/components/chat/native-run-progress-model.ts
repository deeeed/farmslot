import { html, nothing, type TemplateResult } from 'lit';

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
  type RunChecklistProgressView,
  selectMatchingNativeTaskProgress,
} from '@farmslot/review-dispatch';

import '../runs/run-checklist-progress.js';

import type { NativeWorkerViewTarget } from './native-worker-target.js';

export type NativeRunStepPill = NativeRunStepItem;
export type { NativeRunChecklistItem, NativeRunProgressTarget };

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
export const runProgressQueryTarget = nativeRunProgressQueryTarget;

/**
 * Return `result.structured` only when the cached `task.progress` response belongs to
 * the run's current checklist target/attempt, rejecting stale checklists left over from
 * a prior actor (e.g. `review` -> `review-fix`) or an earlier attempt on the same slot.
 */
export const selectMatchingTaskProgress = selectMatchingNativeTaskProgress;

/**
 * Build the pure view model for the inline run progress & checklist strip.
 * Pass `{ includeItems: false }` while collapsed to avoid flattening checklist rows on updates.
 */
export function buildNativeRunStripModel(
  run: RunListRow | null | undefined,
  progress: TaskProgressStructured | TaskProgressSummary | null | undefined,
  options?: { includeItems?: boolean },
): NativeRunStripModel | null {
  const model = buildNativeRunProgressModel(run, progress, {
    includeItems: options?.includeItems,
    stepLabelPrefix: 'step',
  });
  if (!model) return null;

  return {
    runId: model.runId,
    ticketOrPr: model.ticketOrPr,
    status: model.status,
    statusLabel: model.statusLabel,
    activeStepName: model.activeStepName,
    activeStepIndex: model.activeStepIndex,
    activeStepLabel: model.activeStepLabel,
    completedSteps: model.completedSteps,
    totalSteps: model.totalSteps,
    stepPills: model.stepItems,
    progressSummary: model.progressSummary,
    checklistItems: model.checklistItems,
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
                        <span aria-hidden="true">${runStepStatusMark(pill.status)}</span>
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
                          >${runStepStatusMark(item.status)}</span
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
