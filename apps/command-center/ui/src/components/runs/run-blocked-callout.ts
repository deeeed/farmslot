import { css, html, nothing, unsafeCSS } from 'lit';

import { isHeldForResultDecision, type Run } from '@farmslot/protocol';

import { colors, radii, spacing } from '../../styles/theme-tokens.js';

import { deriveBlockedRunExplanation, isBlockedRunCalloutEligible } from './run-blocked-model.js';
import type { RunDetailHeaderBadges } from './run-detail-model.js';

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

/**
 * Renders `run.error` inside the results card only when the top blocked callout
 * is not already displaying it, preventing duplicate error copy on blocked runs.
 */
export function renderEvidenceErrorNotice(run: Run) {
  if (!run.error || isHeldForResultDecision(run) || isBlockedRunCalloutEligible(run)) {
    return nothing;
  }
  return html`<p role="status">${run.error}</p>`;
}
