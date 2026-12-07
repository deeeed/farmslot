import { html, nothing } from 'lit';

import type {
  DispatchCandidatesResult,
  FlowType,
  PressureAdmissionDecision,
  QueueItem,
  SlotStatus,
} from '@farmslot/protocol';

import '../queue/dispatch-queue-panel.js';

import { renderDispatchCandidateSelection } from './dispatch-wizard-candidates-renderer.js';
import {
  formatRunnerLabel,
  formatTransportLabel,
  resolveTargetSlotSummary,
} from './dispatch-wizard-layout-model.js';
import { renderDispatchPressurePanel } from './dispatch-wizard-pressure-renderer.js';

type DispatchCandidate = DispatchCandidatesResult['candidates'][number];

export interface DispatchContextRailRenderContext {
  flowType: FlowType | null;
  project: string;
  runner: string;
  transport: 'tmux' | 'native';
  reviewMachine: string;
  selectedSlotOverride: string;
  allowAutomaticSlot: boolean;
  loadingCandidates: boolean;
  candidateRefreshFailed: boolean;
  candidates: readonly DispatchCandidate[];
  dispatchableCandidates: readonly DispatchCandidate[];
  allProjectSlots: readonly SlotStatus[];
  nudgeIntents: ReadonlyMap<string, 'nudge' | 'fresh'>;
  nudgeIntentVersion: number;
  sameTaskSlot: SlotStatus | null;
  candidateDispatchable: (candidate: DispatchCandidate) => boolean;
  pressureOverrideAvailable: (candidate: DispatchCandidate) => boolean;
  slotSummaryLabel: (slotId: string) => string;
  selectSlot: (slotId: string) => void;
  refreshSlots: () => void;
  setNudgeIntent: (slotId: string, intent: 'nudge' | 'fresh') => void;
  beginPressureOverride: (slotId: string, intent?: 'nudge' | 'fresh') => void;
  selectedPressureDecision: PressureAdmissionDecision | null;
  pressureOverrideConfirmed: boolean;
  pressureOverrideReason: string;
  setPressureOverrideConfirmed: (confirmed: boolean) => void;
  setPressureOverrideReason: (reason: string) => void;
  refreshPressureDecision: () => void;
  queueItems: readonly QueueItem[];
}

function renderTargetSlotCard(ctx: DispatchContextRailRenderContext) {
  const summary = resolveTargetSlotSummary({
    flowType: ctx.flowType,
    project: ctx.project,
    selectedSlotOverride: ctx.selectedSlotOverride,
    allowAutomaticSlot: ctx.allowAutomaticSlot,
    candidates: ctx.candidates,
    dispatchableCandidates: ctx.dispatchableCandidates,
    allProjectSlots: ctx.allProjectSlots,
    reviewMachine: ctx.reviewMachine,
  });

  if (summary.mode === 'empty') {
    return html`
      <section class="rail-card" data-testid="dispatch-target-summary">
        <div class="rail-card-head">
          <span class="rail-card-title">Target Slot</span>
          <span class="rail-meta-pill"
            >${formatRunnerLabel(ctx.runner)} · ${formatTransportLabel(ctx.transport)}</span
          >
        </div>
        <div class="rail-empty">
          Select flow &amp; project to preview target slot, host readiness, and pressure checks.
        </div>
      </section>
    `;
  }

  if (summary.mode === 'review-workspace') {
    return html`
      <section class="rail-card" data-testid="dispatch-target-summary">
        <div class="rail-card-head">
          <span class="rail-card-title">Review Workspace</span>
          <span class="rail-meta-pill ok">${summary.reviewMachineLabel}</span>
        </div>
        <div class="rail-empty">
          Reviews run in an isolated workspace on
          <strong>${summary.reviewMachineLabel}</strong> without reserving an app slot.
        </div>
      </section>
    `;
  }

  return html`
    <section class="rail-card" data-testid="dispatch-target-summary">
      <div class="rail-card-head">
        <span class="rail-card-title">Target Slot</span>
        <span class="rail-meta-pill ${summary.readyCount > 0 ? 'ok' : ''}">
          ${summary.readyCount}/${summary.totalCount} ready
        </span>
      </div>
      ${summary.slotId
        ? html`
            <div class="rail-summary-grid" data-testid="dispatch-resolved-slot">
              <span class="rail-summary-slot">${summary.slotId}</span>
              ${summary.automatic ? html`<span>(auto)</span>` : html`<span>(pinned)</span>`}
              ${summary.machine ? html`<span>· ${summary.machine}</span>` : nothing}
              ${summary.platform ? html`<span>· ${summary.platform}</span>` : nothing}
              ${summary.branch ? html`<span>· ${summary.branch}</span>` : nothing}
            </div>
          `
        : nothing}
      ${renderDispatchCandidateSelection({
        project: ctx.project,
        slotOverride: ctx.selectedSlotOverride,
        loadingCandidates: ctx.loadingCandidates,
        candidateRefreshFailed: ctx.candidateRefreshFailed,
        candidates: ctx.candidates,
        dispatchableCandidates: ctx.dispatchableCandidates,
        nudgeIntents: ctx.nudgeIntents,
        nudgeIntentVersion: ctx.nudgeIntentVersion,
        sameTaskSlot: ctx.sameTaskSlot,
        candidateDispatchable: ctx.candidateDispatchable,
        pressureOverrideAvailable: ctx.pressureOverrideAvailable,
        slotSummaryLabel: ctx.slotSummaryLabel,
        selectSlot: ctx.selectSlot,
        allowAutomaticSlot: ctx.allowAutomaticSlot,
        refreshSlots: ctx.refreshSlots,
        setNudgeIntent: ctx.setNudgeIntent,
        beginPressureOverride: ctx.beginPressureOverride,
      })}
      ${renderDispatchPressurePanel({
        decision: ctx.selectedPressureDecision,
        overrideConfirmed: ctx.pressureOverrideConfirmed,
        overrideReason: ctx.pressureOverrideReason,
        setOverrideConfirmed: ctx.setPressureOverrideConfirmed,
        setOverrideReason: ctx.setPressureOverrideReason,
        refreshDecision: ctx.refreshPressureDecision,
      })}
    </section>
  `;
}

export function renderDispatchContextRail(ctx: DispatchContextRailRenderContext) {
  return html`
    <aside class="dispatch-rail" data-testid="dispatch-context-rail">
      ${renderTargetSlotCard(ctx)}
      <dispatch-queue-panel
        .items=${ctx.queueItems}
        .panelTitle=${'Dispatch Queue'}
        ?compact=${true}
      ></dispatch-queue-panel>
    </aside>
  `;
}
