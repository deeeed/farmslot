import { html, nothing, type TemplateResult } from 'lit';

import type {
  NativeSessionHealthExplanation,
  NativeSessionHealthTone,
} from '@farmslot/protocol/native-session-models';

const DETAILS_STYLE = html`<style>
  .session-health-details {
    flex-shrink: 0;
    margin: 0 10px 6px;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid rgba(245, 158, 11, 0.45);
    background: var(--bg-surface, #18181b);
    font-size: 12px;
    line-height: 1.45;
    max-height: 50vh;
    overflow: auto;
  }
  .session-health-details:focus {
    outline: none;
  }
  .session-health-details:focus-visible {
    outline: 2px solid rgba(147, 197, 253, 0.8);
    outline-offset: 1px;
  }
  .session-health-details[data-tone='critical'] {
    border-color: rgba(239, 68, 68, 0.55);
  }
  .session-health-details-headline {
    font-weight: 600;
    margin-bottom: 6px;
  }
  .session-health-details-metrics {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    margin: 0 0 6px;
  }
  .session-health-details-metrics div {
    display: flex;
    gap: 5px;
  }
  .session-health-details-metrics dt {
    color: var(--text-secondary, #a1a1aa);
  }
  .session-health-details-metrics dd {
    margin: 0;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .session-health-details-metrics dd[data-tone='warn'] {
    color: #f59e0b;
  }
  .session-health-details-metrics dd[data-tone='critical'] {
    color: #ef4444;
  }
  .session-health-details h4 {
    margin: 8px 0 2px;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-secondary, #a1a1aa);
  }
  .session-health-details ul {
    margin: 0;
    padding-left: 16px;
  }
  .session-health-details-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 8px;
  }
  .session-health-details-actions button {
    font-size: 11px;
    padding: 3px 8px;
  }
  @media (max-width: 520px) {
    .session-health-details {
      margin: 0 6px 6px;
    }
  }
</style>`;

export interface SessionHealthDetailsModel {
  tone: Exclude<NativeSessionHealthTone, 'ok'>;
  explanation: NativeSessionHealthExplanation;
  canCompact: boolean;
  canStartHere: boolean;
  /** Already snoozed for this session, so the snooze action has nothing left to do. */
  snoozed: boolean;
  /** The last copy of the brief failed, so the primary action offers a retry. */
  copyFailed: boolean;
}

export interface SessionHealthDetailsActions {
  onConfirmHandover(): void;
  onCompact(): void;
  /** The rollover asks in its own panel, so this one gives way to it. */
  onRollOver(): void;
  onSnooze(): void;
  onClose(): void;
}

export const SESSION_HEALTH_DETAILS_ID = 'native-session-health-details';

/** The explanation panel: metrics, why it appeared, what handing over does, then the actions. */
export function renderSessionHealthDetails(
  model: SessionHealthDetailsModel,
  actions: SessionHealthDetailsActions,
  rollover: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  const { explanation, tone } = model;
  return html`${DETAILS_STYLE}
    <section
      class="session-health-details"
      id=${SESSION_HEALTH_DETAILS_ID}
      data-testid="native-session-health-details"
      data-tone=${tone}
      data-urgency=${explanation.urgency}
      aria-label="Session health details"
      tabindex="-1"
    >
      <div class="session-health-details-headline">${explanation.headline}</div>
      ${explanation.metrics.length > 0
        ? html`<dl class="session-health-details-metrics">
            ${explanation.metrics.map(
              (metric) =>
                html`<div>
                  <dt>${metric.label}</dt>
                  <dd data-tone=${metric.tone}>${metric.value}</dd>
                </div>`,
            )}
          </dl>`
        : nothing}
      <h4>Why this appeared</h4>
      <ul data-testid="native-session-health-why">
        ${explanation.whyTriggered.map((line) => html`<li>${line}</li>`)}
      </ul>
      <h4>What the handover brief does</h4>
      <ul data-testid="native-session-health-what">
        ${explanation.whatHandoverDoes.map((line) => html`<li>${line}</li>`)}
      </ul>
      <div class="session-health-details-actions">
        <button
          type="button"
          class="primary"
          data-testid="native-session-health-confirm-handover"
          @click=${actions.onConfirmHandover}
        >
          ${model.canStartHere
            ? 'Start new session with brief'
            : model.copyFailed
              ? 'Copy failed. Retry'
              : 'Copy brief'}
        </button>
        ${model.canCompact
          ? html`<button
              type="button"
              data-testid="native-session-health-details-compact"
              @click=${actions.onCompact}
            >
              Compact context
            </button>`
          : nothing}
        <span @click=${actions.onRollOver}>${rollover}</span>
        ${model.snoozed
          ? nothing
          : html`<button
              type="button"
              data-testid="native-session-health-details-snooze"
              @click=${actions.onSnooze}
            >
              ${tone === 'critical' ? 'Collapse to pill' : 'Snooze until critical'}
            </button>`}
        <button
          type="button"
          data-testid="native-session-health-details-close"
          @click=${actions.onClose}
        >
          Close
        </button>
      </div>
    </section>`;
}
