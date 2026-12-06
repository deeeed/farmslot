/**
 * Run Detail resource-posture summary (ADR-054, deliverable 7).
 *
 * Pure posture projections and label formatters live in `@farmslot/protocol/run-posture`.
 * This module keeps the Command Center Lit templates and theme styling.
 */
import { html, nothing } from 'lit';

import {
  gateParkStateLabel,
  gateParkSummaryLine,
  type GateParkView,
  type ResourcePostureRowStatus,
  type RunResourceWait,
} from '@farmslot/protocol';
import {
  formatPostureTransitionLine,
  formatResourceWaitLine,
  postureLabel,
  posturePolicyLine,
  postureTransitionFailuresToShow,
  rejectionMessage,
  type RunPostureResolutionState,
  type RunPostureStatusState,
  summarizeRunPosture,
  transitionOutcomeLabel,
} from '@farmslot/protocol/run-posture/resource';

import { colors, fonts } from '../../styles/theme-tokens.js';

export {
  dispositionLabel,
  policySourceLabel,
  postureCapabilityRow,
  postureLabel,
  postureTransitionFailuresToShow,
  rejectionMessage,
  type RunPostureCapabilityRow,
  runPostureHeaderSummary,
  type RunPostureResolutionState,
  type RunPostureStatusState,
  type RunPostureSummary,
  summarizeRunPosture,
  transitionOutcomeLabel,
} from '@farmslot/protocol/run-posture/resource';

/** Detailed waiting line for a run queued behind (or granted) a scoped resource claim. */
export function resourceWaitLine(wait: RunResourceWait): string {
  return formatResourceWaitLine(wait, 'detailed');
}

function rowStatusColor(rowStatus: ResourcePostureRowStatus): string {
  if (rowStatus === 'matches') return colors.statusOk;
  if (rowStatus === 'mismatch') return colors.statusFail;
  return colors.textMuted;
}

const POSTURE_STYLES = html`
  <style>
    .posture-panel {
      margin-top: 16px;
      border: 1px solid ${colors.bgCard};
      border-radius: 4px;
      background: ${colors.bgSurface};
      padding: 10px 12px;
    }
    .posture-title {
      font-size: ${fonts.sizeXs};
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: ${colors.textMuted};
      margin-bottom: 8px;
    }
    .posture-headline {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 10px;
      font-size: ${fonts.sizeXs};
    }
    .posture-name {
      font-weight: 700;
      color: ${colors.textPrimary};
      font-size: ${fonts.sizeSm};
    }
    .posture-source,
    .posture-counts,
    .posture-transition {
      color: ${colors.textMuted};
      font-family: ${fonts.mono};
      font-size: ${fonts.sizeXs};
    }
    .posture-transition {
      margin-top: 6px;
    }
    .posture-failure {
      margin-top: 6px;
      color: ${colors.statusFail};
      font-size: ${fonts.sizeXs};
    }
    .posture-diagnostic summary {
      color: ${colors.textMuted};
      cursor: pointer;
    }
    .posture-row {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 8px;
      padding: 6px 0;
      border-top: 1px solid ${colors.bgCard};
      font-size: ${fonts.sizeXs};
    }
    .posture-cap {
      font-family: ${fonts.mono};
      color: ${colors.textPrimary};
      min-width: 190px;
    }
    .posture-desired,
    .posture-observed {
      font-family: ${fonts.mono};
      color: ${colors.textMuted};
    }
    .posture-reason {
      flex-basis: 100%;
      color: ${colors.textMuted};
    }
    .posture-empty {
      color: ${colors.textMuted};
      font-size: ${fonts.sizeXs};
    }
    .posture-park {
      margin-top: 8px;
      border-top: 1px solid ${colors.bgCard};
      padding-top: 8px;
      color: ${colors.textMuted};
      font-size: ${fonts.sizeXs};
    }
    .posture-park-headline {
      color: ${colors.textPrimary};
      font-family: ${fonts.mono};
    }
    .posture-park-line {
      font-family: ${fonts.mono};
      margin-top: 3px;
    }
  </style>
`;

export function renderRunPostureResolution(state: RunPostureResolutionState): unknown {
  const withheld = state.withheldChoiceReason
    ? html`<div class="posture-failure" role="alert" data-testid="run-posture-choice-withheld">
        ${state.withheldChoiceReason}
      </div>`
    : nothing;
  if (state.reconciliationPending) {
    return html`${withheld}
      <div class="posture-transition" data-testid="run-posture-reconciliation-pending">
        The Gateway has not finished reconciling your last resolution, so its outcome is not known
        yet.
      </div>`;
  }
  const transition = state.appliedTransition;
  if (!transition) return withheld;
  return html`
    ${withheld}
    <div class="posture-transition" data-testid="run-posture-resolution">
      ${state.appliedTransitionAttributed
        ? 'Your last resolution'
        : 'Run posture after resolution'}:
      ${postureLabel(transition.posture)} · ${transitionOutcomeLabel(transition.outcome)} ·
      ${transition.completedAt ?? transition.requestedAt}
    </div>
    ${transition.rejection
      ? html`<div
          class="posture-failure"
          role="alert"
          data-testid="run-posture-resolution-rejection"
        >
          ${rejectionMessage(transition.rejection)}
        </div>`
      : nothing}
    ${transition.failures.map(
      (failure) =>
        html`<div
          class="posture-failure"
          role="alert"
          data-testid="run-posture-resolution-failure-${failure.capabilityId}"
        >
          ${failure.capabilityId}: ${failure.reason}
        </div>`,
    )}
  `;
}

/**
 * The run's gate park, rendered from the shared protocol reading.
 * The freed line is historical; current occupancy is only the restore target's verdict.
 */
export function renderRunGatePark(view: GateParkView | null): unknown {
  if (!view) return nothing;
  const target = view.restoreTarget;
  return html`
    <div
      class="posture-park"
      data-testid="run-posture-gate-park"
      data-slot-state=${view.slotState}
      data-slot-disposition=${view.slotDisposition}
      data-freed-slot=${view.freedSlotId ?? ''}
      data-restore-first=${String(view.restoreBeforeGateAnswer)}
      data-restore-available=${target.available === null ? 'unknown' : String(target.available)}
      data-restore-stage=${view.restoreStage.state}
      data-restore-slot=${target.slotId}
      data-restore-original-slot=${target.originalSlotId}
    >
      <div class="posture-park-headline" data-testid="run-posture-gate-park-state">
        ${gateParkStateLabel(view)}
      </div>
      <div class="posture-park-line" data-testid="run-posture-gate-park-summary">
        ${gateParkSummaryLine(view)}
      </div>
      ${view.freedSlotId
        ? html`<div class="posture-park-line" data-testid="run-posture-gate-park-freed">
            This run released ${view.freedSlotId} to dispatch.
          </div>`
        : nothing}
      ${target.slotId === target.originalSlotId
        ? nothing
        : html`<div class="posture-park-line" data-testid="run-posture-gate-park-rehome">
            ${target.originalSlotId} was taken, so this run is being restored into ${target.slotId}
            instead — attach there, not to ${target.originalSlotId}.
          </div>`}
      <div class="posture-park-line" data-testid="run-posture-gate-park-target">
        Restore target ${target.slotId} —
        ${target.available === null
          ? 'availability not read; ask the Gateway with a restore preview'
          : target.available
            ? `available${target.reason ? `: ${target.reason}` : ''}`
            : `not available${target.reason ? `: ${target.reason}` : ''}`}
      </div>
      ${view.refusal
        ? html`<div
            class="posture-failure"
            role="alert"
            data-testid="run-posture-gate-park-refusal"
          >
            Last restore refused (${view.refusal.code}): ${view.refusal.reason}
          </div>`
        : nothing}
    </div>
  `;
}

export function renderRunPostureSummary(
  state: RunPostureStatusState,
  resolution: RunPostureResolutionState = {},
  gatePark: GateParkView | null = null,
  slotId?: string | null,
): unknown {
  if (state.status === 'idle' && !gatePark) return nothing;
  if (state.status === 'idle') {
    return html`${POSTURE_STYLES}
      <section class="posture-panel" aria-label="Resource posture" data-testid="run-posture">
        <div class="posture-title">Resource posture</div>
        ${renderRunPostureResolution(resolution)} ${renderRunGatePark(gatePark)}
        <div class="posture-empty" data-testid="run-posture-unread">
          Posture status has not been read for this run.
        </div>
      </section>`;
  }
  if (state.status === 'loading' && !state.state) {
    return html`${POSTURE_STYLES}
      <section class="posture-panel" aria-label="Resource posture" data-testid="run-posture">
        <div class="posture-title">Resource posture</div>
        ${renderRunPostureResolution(resolution)} ${renderRunGatePark(gatePark)}
        <div class="posture-empty">Loading posture…</div>
      </section>`;
  }
  if (state.status === 'error' || !state.state) {
    return html`${POSTURE_STYLES}
      <section class="posture-panel" aria-label="Resource posture" data-testid="run-posture">
        <div class="posture-title">Resource posture</div>
        ${renderRunPostureResolution(resolution)} ${renderRunGatePark(gatePark)}
        <div class="posture-failure" role="alert" data-testid="run-posture-error">
          ${state.message ?? 'Posture status is unavailable.'}
        </div>
      </section>`;
  }
  const summary = summarizeRunPosture(state.state);
  const transition = summary.lastTransition;
  const cleanupCount = summary.rows.filter((row) => row.cleanupFailure).length;
  return html`
    ${POSTURE_STYLES}
    <section
      class="posture-panel"
      aria-label="Resource posture"
      data-testid="run-posture"
      data-posture=${summary.posture}
      data-policy-source=${summary.policySource}
      data-retained-count=${String(summary.counts.retained)}
      data-warm-count=${String(summary.counts.warm)}
      data-stopped-count=${String(summary.counts.stopped)}
      data-failed-count=${String(summary.counts.failed)}
      data-unresolved-count=${String(summary.counts.unresolved)}
      data-resource-wait-position=${summary.resourceWait
        ? String(summary.resourceWait.position)
        : ''}
    >
      <div class="posture-title">Resource posture</div>
      <div class="posture-headline">
        <span class="posture-name" data-testid="run-posture-name">${summary.postureLabel}</span>
        <span class="posture-source" data-testid="run-posture-source"
          >${posturePolicyLine(summary)}</span
        >
        <span class="posture-counts" data-testid="run-posture-counts"
          >${summary.counts.retained} retained · ${summary.counts.warm} warm ·
          ${summary.counts.stopped} stopped ·
          ${cleanupCount
            ? `${cleanupCount} need reconciliation`
            : `${summary.counts.failed} failed`}${cleanupCount &&
          summary.counts.failed > cleanupCount
            ? ` · ${summary.counts.failed - cleanupCount} failed`
            : ''}${summary.counts.unresolved
            ? ` · ${summary.counts.unresolved} unresolved`
            : ''}</span
        >
        <span class="posture-source" data-testid="run-posture-worker"
          >worker ${summary.workerRetained ? 'retained' : 'stopped'}</span
        >
      </div>
      ${slotId && summary.rows.some((row) => row.cleanupFailure)
        ? html`<div class="posture-transition" data-testid="run-posture-recovery" role="alert">
            Cleanup is unresolved.
            <a href=${`#slot/${encodeURIComponent(slotId)}?activity=info`}
              >Open slot resource controls</a
            >
            Check the current slot owner before retrying stop on the affected provider.
          </div>`
        : nothing}
      ${summary.resourceWait
        ? html`<div
            class="posture-transition"
            data-testid="run-posture-resource-wait"
            data-resource-wait-claim=${summary.resourceWait.claimId}
            data-resource-wait-phase=${summary.resourceWait.phase}
            data-resource-wait-blocking-run=${summary.resourceWait.blockingOwner.runId}
          >
            ${resourceWaitLine(summary.resourceWait)}
          </div>`
        : nothing}
      ${renderRunPostureResolution(resolution)} ${renderRunGatePark(gatePark)}
      ${transition
        ? html`
            <div class="posture-transition" data-testid="run-posture-transition">
              ${formatPostureTransitionLine(transition, { includeTimestamp: true })}
            </div>
            ${transition.effects.length
              ? html`<div class="posture-transition" data-testid="run-posture-effects">
                  Effects: ${transition.effects.join('; ')}
                </div>`
              : nothing}
            ${transition.rejection
              ? html`<div class="posture-failure" role="alert" data-testid="run-posture-rejection">
                  ${rejectionMessage(transition.rejection)}
                </div>`
              : nothing}
            ${postureTransitionFailuresToShow(summary).map(
              (failure) =>
                html`<div
                  class="posture-failure"
                  role="alert"
                  data-testid="run-posture-failure-${failure.capabilityId}"
                >
                  ${failure.capabilityId}: ${failure.reason}
                </div>`,
            )}
          `
        : nothing}
      ${summary.rows.length === 0
        ? html`<div class="posture-empty" data-testid="run-posture-empty">
            This run holds no runtime capabilities.
          </div>`
        : summary.rows.map(
            (row) => html`
              <div
                class="posture-row"
                data-testid="run-posture-row-${row.capabilityId}"
                data-desired=${row.desiredDisposition}
                data-observed=${row.observedState}
                data-row-status=${row.rowStatus}
              >
                <span class="posture-cap">${row.capabilityId}</span>
                <span class="posture-desired">wants ${row.desiredLabel}</span>
                <span class="posture-observed" style="color:${rowStatusColor(row.rowStatus)}"
                  >${row.cleanupFailure
                    ? 'provider state uncertain (cleanup unresolved)'
                    : `observed ${row.observedState} (${row.rowStatusLabel})`}</span
                >
                ${row.targetLabel
                  ? html`<span
                      class="posture-desired"
                      data-testid="run-posture-target-${row.capabilityId}"
                      >target ${row.targetLabel}</span
                    >`
                  : nothing}
                ${row.warmUntil
                  ? html`<span class="posture-desired">warm until ${row.warmUntil}</span>`
                  : nothing}
                ${row.lastCheckedAt
                  ? html`<span class="posture-desired">last checked ${row.lastCheckedAt}</span>`
                  : nothing}
                <span class="posture-reason">${row.reason}</span>
                ${row.cleanupFailure
                  ? html`<details
                      class="posture-diagnostic"
                      data-testid="run-posture-diagnostic-${row.capabilityId}"
                    >
                      <summary>Cleanup details</summary>
                      <span class="posture-failure">Cleanup failed: ${row.cleanupFailure}</span>
                    </details>`
                  : nothing}
              </div>
            `,
          )}
    </section>
  `;
}
