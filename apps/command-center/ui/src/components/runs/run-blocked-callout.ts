import { css, html, nothing, unsafeCSS } from 'lit';

import { isHeldForResultDecision, type Run } from '@farmslot/protocol';

import { colors, radii, spacing } from '../../styles/theme-tokens.js';

import { deriveBlockedRunExplanation, isBlockedRunCalloutEligible } from './run-blocked-model.js';
import { canRetryReviewStep, type RunDetailHeaderBadges } from './run-detail-model.js';
import {
  formatEngineIdentifier,
  isReviewStepOnlyFailure,
  resolveReviewStepEngine,
} from './run-utils.js';

export const runStatusBadgeStyles = css`
  .status-badge {
    flex-shrink: 0;
    white-space: nowrap;
  }
`;

export const runBlockedCalloutStyles = css`
  .blocked-callout {
    border: 1px solid ${unsafeCSS(colors.statusWarn)}55;
    border-left: 3px solid ${unsafeCSS(colors.statusWarn)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.statusWarn)}12;
    padding: ${unsafeCSS(spacing.md)};
    margin-bottom: ${unsafeCSS(spacing.md)};
    font-size: 12px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .blocked-callout-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .blocked-callout-title {
    color: ${unsafeCSS(colors.statusWarn)};
    font-size: 13px;
    font-weight: 700;
  }
  .blocked-callout-badge {
    display: inline-flex;
    align-items: center;
    border: 1px solid ${unsafeCSS(colors.statusWarn)}66;
    background: ${unsafeCSS(colors.statusWarn)}18;
    color: ${unsafeCSS(colors.statusWarn)};
    border-radius: 999px;
    padding: 2px 8px;
    white-space: nowrap;
    flex-shrink: 0;
    font-size: 11px;
    font-weight: 700;
  }
  .blocked-callout-body {
    display: grid;
    gap: 6px;
  }
  .blocked-callout-row {
    display: grid;
    grid-template-columns: 110px minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.sm)};
    align-items: baseline;
  }
  .blocked-callout-label {
    color: ${unsafeCSS(colors.statusWarn)};
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .blocked-callout-text {
    color: ${unsafeCSS(colors.textPrimary)};
    margin: 0;
  }
  .blocked-callout-next {
    color: ${unsafeCSS(colors.textSecondary)};
    margin: 0;
  }
  @media (max-width: 640px) {
    .blocked-callout-row {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
    }
  }
  .evidence-card.evidence-card-blocked {
    border-color: ${unsafeCSS(colors.statusWarn)}55;
    border-left: 3px solid ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}0d;
  }
  .evidence-card.evidence-card-blocked .evidence-badge {
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}18;
  }
  .evidence-blocked-reason {
    border-left: 2px solid ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}14;
    border-radius: 0 ${unsafeCSS(radii.sm)} ${unsafeCSS(radii.sm)} 0;
    padding: 6px 10px;
    margin: 0 0 ${unsafeCSS(spacing.sm)};
    color: ${unsafeCSS(colors.textPrimary)};
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .evidence-blocked-reason strong {
    color: ${unsafeCSS(colors.statusWarn)};
  }
`;

export function renderBlockedRunCallout(run: Run, artifactCount: number) {
  const explanation = deriveBlockedRunExplanation(run, artifactCount);
  if (!explanation) return nothing;
  return html`
    <section
      class="blocked-callout"
      data-testid="run-blocked-callout"
      data-blocked-kind=${explanation.kind}
      data-severity="warn"
      role="status"
      aria-label=${explanation.heading}
    >
      <div class="blocked-callout-head">
        <div class="blocked-callout-title">${explanation.heading}</div>
        <span class="blocked-callout-badge">${explanation.badge}</span>
      </div>
      <div class="blocked-callout-body">
        <div class="blocked-callout-row">
          <span class="blocked-callout-label">Why it stopped</span>
          <p class="blocked-callout-text" data-testid="run-blocked-reason">${explanation.reason}</p>
        </div>
        <div class="blocked-callout-row">
          <span class="blocked-callout-label">Next step</span>
          <p class="blocked-callout-next" data-testid="run-blocked-next-step">
            ${explanation.nextStep}
          </p>
        </div>
      </div>
    </section>
  `;
}

export function renderRunDetailHeaderBadgePills(badges: RunDetailHeaderBadges) {
  return html`
    <span
      class="status-badge ${badges.isActivityLabel ? 'run-activity-label' : ''}"
      data-testid="run-status-badge"
      style="border:1px solid ${badges.statusColor}; color:${badges.statusColor}"
      title=${badges.statusTitle ?? nothing}
      >${badges.statusLabel}</span
    >
    ${badges.dispositionLabel
      ? html`<span
          class="status-badge"
          data-testid="run-disposition-badge"
          style="border:1px solid ${badges.dispositionColor}; color:${badges.dispositionColor}"
          title=${badges.dispositionTitle ?? nothing}
          >${badges.dispositionLabel}</span
        >`
      : nothing}
  `;
}

export function runEvidenceCardMeta(run: Run): { className: string; severity: 'warn' | 'default' } {
  const blockedSeverity = isBlockedRunCalloutEligible(run);
  return {
    className: blockedSeverity ? 'evidence-card evidence-card-blocked' : 'evidence-card',
    severity: blockedSeverity ? 'warn' : 'default',
  };
}

export function renderEvidenceErrorNotice(run: Run) {
  if (!run.error || isHeldForResultDecision(run)) return nothing;
  if (!isBlockedRunCalloutEligible(run)) return html`<p role="status">${run.error}</p>`;
  return html`<div
    class="evidence-blocked-reason"
    data-testid="run-results-blocked-reason"
    role="status"
  >
    <strong>Blocked reason:</strong> ${run.error}
  </div>`;
}

export interface RunErrorBoxActions {
  actionsBlocked: boolean;
  rereviewInFlight: boolean;
  onReplayReview: () => void;
  onRereviewLatestHead: () => void;
  onDiagnoseFailure: () => void;
}

export function renderRunErrorBox(r: Run, actions: RunErrorBoxActions) {
  if (!r.error || r.output) return nothing;
  const reviewOnlyFailure = isReviewStepOnlyFailure(r);
  const blockedWarn = isBlockedRunCalloutEligible(r);
  const warnTone = reviewOnlyFailure || blockedWarn;
  const reviewerLabel = reviewOnlyFailure ? formatEngineIdentifier(resolveReviewStepEngine(r)) : '';
  const showStaleRereview =
    r.flowType === 'review-pr' &&
    !r.reviewWorkspace &&
    (r.status === 'blocked' || r.status === 'done' || r.status === 'failed') &&
    r.steps.some((step) => step.detail === 'stale-review');
  return html`
    <div
      class="error-box ${warnTone ? 'error-box-warn' : ''}"
      data-testid="run-error-box"
      data-severity=${warnTone ? 'warn' : 'fail'}
    >
      ${reviewOnlyFailure
        ? html`<div class="error-box-heading">
            Review step failed${reviewerLabel ? ` (${reviewerLabel})` : ''}
          </div>`
        : blockedWarn
          ? html`<div class="error-box-heading">Blocked reason</div>`
          : nothing}
      <div>${r.error}</div>
      ${canRetryReviewStep(r, actions.actionsBlocked)
        ? html`
            <button
              class="gate-action-btn"
              data-testid="run-error-retry-review"
              style="margin-top:${spacing.sm}; border-color:${colors.statusWarn}; color:${colors.statusWarn}; padding:4px 12px; font-size:11px"
              title="Retry the failed review step on the retained slot"
              ?disabled=${actions.actionsBlocked}
              @click=${actions.onReplayReview}
            >
              Retry review
            </button>
          `
        : nothing}
      ${showStaleRereview
        ? html`
            <button
              class="gate-action-btn"
              data-testid="run-rereview-latest-head"
              ?disabled=${actions.rereviewInFlight}
              style="margin-top:${spacing.sm}; padding:4px 12px; font-size:11px"
              title="Start a new review round on the PR's current head, resuming this reviewer session when it is still available"
              @click=${actions.onRereviewLatestHead}
            >
              Re-review on latest head
            </button>
          `
        : nothing}
      ${r.status === 'failed'
        ? html`
            <button
              class="gate-action-btn"
              style="margin-top:${spacing.sm}; border-color:${colors.statusFail}; color:${colors.statusFail}; padding:4px 12px; font-size:11px"
              @click=${actions.onDiagnoseFailure}
            >
              Ask Co-Pilot why
            </button>
          `
        : nothing}
    </div>
  `;
}
