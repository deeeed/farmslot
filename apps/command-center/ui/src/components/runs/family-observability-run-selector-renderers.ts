import { html, nothing } from 'lit';

import type {
  FamilyObservabilityRunSummary,
  FamilyObservabilitySnapshot,
} from '@farmslot/protocol';
import {
  buildFamilyIterationLedgerPresentation,
  type RetrospectiveResolvedActionTone,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { renderEvalRunIdentity } from '../shared/eval-run-badge.js';
import { renderRunTitle } from '../shared/run-title.js';

import { familyLedgerEntry } from './family-observability-diff-model.js';
import {
  hasModelDrift,
  hasUsageMetrics,
  runBadgeColor,
  terminalRunEmphasisClass,
  usageCaptureReason,
} from './family-observability-display-model.js';
import { familyRunBadgeLabel } from './family-observability-evidence.js';
import {
  pendingRetrospectiveDecision,
  resolvedRetrospectiveDecision,
  retrospectiveResolutionPresentation,
} from './family-observability-retrospective-model.js';
import { resolveRunDispositionBadge } from './run-blocked-model.js';
import { familyLedgerTurnLabel, formatCreatedAt, runStatusColor } from './run-utils.js';

interface FamilyRunSelectorRenderOptions {
  snapshot: FamilyObservabilitySnapshot;
  selectedRun: FamilyObservabilityRunSummary | null;
  onSelectRun: (runId: string) => void;
  onOpenSlot: (slotId: string, event: Event) => void;
  renderRunDiffLink: (
    snapshot: FamilyObservabilitySnapshot,
    run: FamilyObservabilityRunSummary,
    compact: boolean,
  ) => unknown;
}

export function renderFamilyRunSelector(options: FamilyRunSelectorRenderOptions) {
  const iteration = buildFamilyIterationLedgerPresentation(options.snapshot);
  const runsById = new Map(options.snapshot.runs.map((run) => [run.runId, run]));
  const cardsByRunId = new Map(iteration.cards.map((card) => [card.runId, card]));
  const orderedRuns = iteration.cards
    .map((card) => runsById.get(card.runId))
    .filter((run): run is FamilyObservabilityRunSummary => Boolean(run));
  return html`
    <section class="panel timeline primary-run-selector">
      <div class="panel-title">
        Run selector <span class="panel-hint">· pick an iteration to inspect</span>
      </div>
      ${orderedRuns.map((run) =>
        renderFamilyRunSelectorItem(options, run, cardsByRunId.get(run.runId)?.reason),
      )}
    </section>
  `;
}

function renderFamilyRunSelectorItem(
  options: FamilyRunSelectorRenderOptions,
  run: FamilyObservabilityRunSummary,
  reason: string | undefined,
) {
  const selected = options.selectedRun?.runId === run.runId;
  const flow = runBadgeColor(run);
  const status = runStatusColor(run.status);
  const entry = familyLedgerEntry(options.snapshot, run.runId);
  const usageMissing = !hasUsageMetrics(run);
  const modelDrift = hasModelDrift(run);
  const disposition = resolveRunDispositionBadge({ status: run.status, metrics: run.metrics });
  const pendingRetro = pendingRetrospectiveDecision(run);
  const resolvedRetro = pendingRetro ? null : resolvedRetrospectiveDecision(run);
  const retroBadge =
    resolvedRetro && resolvedRetro.resolvedAction !== 'superseded'
      ? retrospectiveResolutionPresentation(resolvedRetro)
      : null;
  return html`
    <button
      class="run-item ${selected ? 'selected' : ''} ${terminalRunEmphasisClass(run.status)}"
      style=${`--run-status-color:${status}; --run-status-bg:${status}18`}
      data-testid=${`family-run-${run.runId}`}
      @click=${() => options.onSelectRun(run.runId)}
    >
      <div class="run-item-top">
        <span class="badge" style=${`background:${flow}; color:#000`}
          >${familyRunBadgeLabel(run)}</span
        >
        <span class="badge status" style=${`border-color:${status}; color:${status}`}
          >${run.status}</span
        >
        ${disposition.label
          ? html`<span
              class="badge status"
              style=${`border-color:${disposition.color}; color:${disposition.color}`}
              title=${disposition.title ?? nothing}
              >${disposition.label}</span
            >`
          : nothing}
        ${run.slotId
          ? renderSlotBadge(run.slotId, options.onOpenSlot)
          : html`<span class="badge warn">Slot unknown</span>`}
        ${run.variant
          ? html`<span
              class="badge status"
              style=${`border-color:${colors.accent}; color:${colors.accent}`}
              >${run.variant}</span
            >`
          : nothing}
        ${entry ? html`<span class="badge ledger">${familyLedgerTurnLabel(entry)}</span>` : nothing}
        ${run.evidenceReview?.errors.length
          ? html`<span class="badge warn" title=${run.evidenceReview.errors.join('; ')}
              >Evidence unavailable</span
            >`
          : run.evidenceReview?.reportAvailable
            ? html`<span
                class="badge"
                title="Retained report available; claim assessment is separate"
                >Report retained</span
              >`
            : nothing}
        ${usageMissing
          ? html`<span class="badge warn" title=${usageCaptureReason(run)}
              >Usage not captured</span
            >`
          : nothing}
        ${modelDrift ? html`<span class="badge warn">Model drift</span>` : nothing}
        ${retroBadge
          ? html`<span
              class="badge status"
              data-testid="family-run-retro-badge"
              data-resolved-action=${retroBadge.actionId}
              data-tone=${retroBadge.tone}
              style=${`border-color:${retroToneColor(retroBadge.tone)}; color:${retroToneColor(retroBadge.tone)}`}
              title=${retroBadge.description}
              >Retro: ${retroBadge.badgeLabel}</span
            >`
          : nothing}
      </div>
      ${renderRunTitle(run, 'run-item-title')} ${renderEvalRunIdentity(run)}
      ${reason ? html`<div class="run-item-reason">${reason}</div>` : nothing}
      <div class="run-item-meta">
        ${run.runId.slice(0, 8)} · ${formatCreatedAt(run.createdAt)} ·
        ${run.slotId ? renderSlotInlineLink(run.slotId, options.onOpenSlot) : html`slot unknown`} ·
        ${run.branch ?? 'no branch'} ·
        ${options.renderRunDiffLink(options.snapshot, run, true)}${run.metrics
          ?.sessionTotalTokens != null
          ? html` · ${run.metrics.sessionTotalTokens.toLocaleString()} tokens`
          : nothing}${run.metrics?.costEstimate != null
          ? html` · $${run.metrics.costEstimate.toFixed(2)}`
          : nothing}
      </div>
    </button>
  `;
}

function retroToneColor(tone: RetrospectiveResolvedActionTone): string {
  switch (tone) {
    case 'positive':
      return colors.statusOk;
    case 'accent':
      return colors.accent;
    case 'warning':
      return colors.statusWarn;
    case 'muted':
      return colors.textMuted;
  }
}

function renderSlotBadge(slotId: string, onOpenSlot: (slotId: string, event: Event) => void) {
  return html`<span
    class="badge slot slot-link"
    title=${`Open slot ${slotId}`}
    @click=${(event: Event) => onOpenSlot(slotId, event)}
    >slot ${slotId}</span
  >`;
}

function renderSlotInlineLink(slotId: string, onOpenSlot: (slotId: string, event: Event) => void) {
  return html`<span
    class="slot-link"
    title=${`Open slot ${slotId}`}
    @click=${(event: Event) => onOpenSlot(slotId, event)}
    >slot ${slotId}</span
  >`;
}
