import { html, nothing } from 'lit';

import type { Run, TaskProgressStructured } from '@farmslot/protocol';
import { isHeldForResultDecision, isTerminalRunStatus } from '@farmslot/protocol';
import { checklistProgressExecution } from '@farmslot/review-dispatch';

import './run-checklist-progress.js';

import { colors } from '../../styles/theme-tokens.js';
import type { ProgressReadNotice } from '../../utils/progress-read-status.js';

import { isInteractiveCompletionAwaitingOperator } from './run-detail-model.js';
import {
  formatDuration,
  formatEngineIdentifier,
  isReviewStepOnlyFailure,
  resolveReviewStepEngine,
} from './run-utils.js';

/** The one-line checklist. Beside the full list, only what that list does not say is left of it. */
export function renderRunChecklistLine(
  run: Run,
  progress: TaskProgressStructured | undefined,
  notice: ProgressReadNotice | undefined,
  listed: boolean,
) {
  const acknowledgedAt = checklistProgressExecution(progress, run)?.acknowledgedAt;
  if (listed && !notice && !acknowledgedAt) return nothing;
  return html`<run-checklist-progress
    .run=${listed && notice?.kind !== 'saved' ? undefined : run}
    .progress=${progress}
    .showSubtasks=${true}
    .stale=${notice?.kind === 'saved'}
    .error=${notice?.kind === 'error' ? notice.text : undefined}
    .acknowledgedAt=${acknowledgedAt}
  ></run-checklist-progress>`;
}

export interface PipelineControlHandlers {
  pause: () => void | Promise<void>;
  resume: () => void | Promise<void>;
  cancel: () => void | Promise<void>;
}

export function renderReviewRecoveryStatus(run: Run) {
  const recovery = run.engineState?.publishGate?.reviewRecovery;
  if (!recovery || recovery.status === 'recovered') return nothing;
  const isReviewFailed = run.status === 'review-failed';
  const reviewer = isReviewFailed ? formatEngineIdentifier(resolveReviewStepEngine(run)) : '';
  const summaryText = isReviewFailed
    ? `Review step failed${reviewer ? ` (${reviewer})` : ''} — slot held for retry${recovery.lastError ? `: ${recovery.lastError}` : ''}`
    : `Review recovery: ${recovery.status}${recovery.lastError ? ` — ${recovery.lastError}` : ''}`;
  return html`
    <div
      class="review-recovery ${isReviewFailed ? 'review-failed' : recovery.status}"
      role="status"
      data-testid="review-recovery-status"
    >
      ${summaryText}
    </div>
  `;
}

export function renderPipelineControls(
  run: Run,
  handlers: PipelineControlHandlers,
  opts: { cancelPending?: boolean } = {},
) {
  const status = run.status;
  const isRunning = ['monitoring', 'ci-watching', 'preparing', 'dispatching'].includes(status);
  const isPaused = status === 'paused';
  const awaitingOperator = isInteractiveCompletionAwaitingOperator(run);
  const isTerminal = isTerminalRunStatus(status);
  // The gateway refuses run.cancel on a held run; Close on its result decision ends it.
  const canCancel = !isTerminal && !isHeldForResultDecision(run);

  return html`
    <div class="controls">
      ${opts.cancelPending ? html`<span class="ctrl-pending">Cancelling run…</span>` : nothing}
      ${!opts.cancelPending && awaitingOperator
        ? html`<span class="ctrl-pending">Awaiting operator action</span>`
        : !opts.cancelPending && isPaused
          ? html` <button class="ctrl-btn ctrl-resume" @click=${handlers.resume}>Resume</button> `
          : !opts.cancelPending && isRunning
            ? html` <button class="ctrl-btn ctrl-pause" @click=${handlers.pause}>Pause</button> `
            : nothing}
      ${canCancel
        ? html`
            <button
              class="ctrl-btn ctrl-cancel"
              ?disabled=${opts.cancelPending}
              @click=${handlers.cancel}
            >
              ${opts.cancelPending ? 'Cancelling…' : 'Cancel'}
            </button>
          `
        : nothing}
    </div>
  `;
}

export interface RunPipelineSummaryModel {
  tone: 'ok' | 'warn' | 'fail' | 'muted';
  icon: string;
  label: string;
  duration: string;
  cost: string;
  engineLabel: string;
  nudgeCount: number;
}

/**
 * Pure presentation model for the summary strip under the pipeline graph.
 *
 * - Non-terminal continuing runs show no terminal summary banner (never red `X FAILURE`).
 * - `review-failed` (held on its slot) and review-step-only failures show an amber
 *   `Review step failed` warning attributed to the reviewer rather than blaming
 *   the implementation runner (`run.metrics.runner/model`).
 */
export function runPipelineSummaryModel(run: Run): RunPipelineSummaryModel | null {
  const isTerminal = isTerminalRunStatus(run.status);
  const reviewOnlyFailure = isReviewStepOnlyFailure(run);
  if (!isTerminal && run.status !== 'review-failed') return null;

  const m = run.metrics;
  const cost = m.costEstimate ? `$${m.costEstimate.toFixed(2)}` : '';

  if (reviewOnlyFailure) {
    const reviewStep = run.steps.find((step) => step.name === 'review');
    const durationMs =
      run.status === 'review-failed' ? (reviewStep?.durationMs ?? m.durationMs) : m.durationMs;
    const reviewer = formatEngineIdentifier(resolveReviewStepEngine(run));
    return {
      tone: 'warn',
      icon: '!',
      label: 'Review step failed',
      duration: durationMs ? formatDuration(durationMs) : '',
      cost,
      engineLabel: reviewer ? `reviewer: ${reviewer}` : '',
      nudgeCount: m.nudgeCount,
    };
  }

  const duration = m.durationMs ? formatDuration(m.durationMs) : '';
  const model = m.model ?? '';
  const runner = m.runner ?? '';
  const outcome = m.outcome ?? run.status;
  const tone: RunPipelineSummaryModel['tone'] =
    outcome === 'success' ? 'ok' : outcome === 'failure' ? 'fail' : 'muted';
  return {
    tone,
    icon: outcome === 'success' ? 'v' : outcome === 'failure' ? 'x' : '-',
    label: outcome,
    duration,
    cost,
    engineLabel: model ? `${runner}/${model}` : '',
    nudgeCount: m.nudgeCount,
  };
}

export function renderRunPipelineSummary(run: Run) {
  const summary = runPipelineSummaryModel(run);
  if (!summary) return nothing;

  const outcomeColor =
    summary.tone === 'ok'
      ? colors.statusOk
      : summary.tone === 'warn'
        ? colors.statusWarn
        : summary.tone === 'fail'
          ? colors.statusFail
          : colors.textMuted;

  return html`
    <div class="run-summary" data-testid="run-pipeline-summary" data-tone=${summary.tone}>
      <span class="summary-outcome" style="color: ${outcomeColor}">
        ${summary.icon} ${summary.label}
      </span>
      ${summary.duration ? html`<span class="summary-item">${summary.duration}</span>` : nothing}
      ${summary.cost
        ? html`<span class="summary-item summary-cost">${summary.cost}</span>`
        : nothing}
      ${summary.engineLabel
        ? html`<span class="summary-item">${summary.engineLabel}</span>`
        : nothing}
      ${summary.nudgeCount > 0
        ? html`<span class="summary-item summary-warn"
            >${summary.nudgeCount} nudge${summary.nudgeCount > 1 ? 's' : ''}</span
          >`
        : nothing}
    </div>
  `;
}
