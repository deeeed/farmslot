import { html, nothing } from 'lit';

import {
  type InteractiveCardTarget,
  type InteractiveConfirmCard,
  type InteractiveReviewClaimVerdict,
  type InteractiveReviewGateCard,
  resolveConfirmCardLabels,
} from '@farmslot/protocol';

import '../../shared/voice-field.js';

import { submitOnEnter } from './native-interactive-card-keyboard.js';
import { renderMediaLightbox, renderMediaStrip } from './native-interactive-card-media-renderer.js';
import {
  renderCardLinks,
  renderOpenTargetButton,
} from './native-interactive-card-shared-renderers.js';
import type { NativeInteractiveCardHost } from './native-interactive-card-types.js';

export function verdictBadgeText(verdict: InteractiveReviewClaimVerdict): string {
  switch (verdict) {
    case 'proven':
      return '✓';
    case 'awaiting-review':
      return '◌';
    case 'failed':
      return '✕';
    case 'unverified':
      return '•';
  }
}

function resolveReviewGateOpenTarget(card: InteractiveReviewGateCard): InteractiveCardTarget {
  const baseOpenTarget: InteractiveCardTarget = card.openTarget ?? {
    view: 'run',
    runId: card.runId,
    tab: 'evidence',
  };
  if (baseOpenTarget.view !== 'run' || baseOpenTarget.runId !== card.runId) {
    return baseOpenTarget;
  }
  return {
    ...baseOpenTarget,
    ...(card.decisionId && !baseOpenTarget.decisionId ? { decisionId: card.decisionId } : {}),
    ...(card.bundleDigest && !baseOpenTarget.bundleDigest
      ? { bundleDigest: card.bundleDigest }
      : {}),
  };
}

function renderReviewGateClaims(card: InteractiveReviewGateCard) {
  if (!card.claims?.length) return nothing;
  return html`<div class="claim-list" data-testid="interactive-gate-claims">
    ${card.claims.map(
      (claim) =>
        html`<span
          class="claim-chip claim-chip--${claim.verdict}"
          data-testid="interactive-gate-claim"
          data-verdict=${claim.verdict}
        >
          <span aria-hidden="true">${verdictBadgeText(claim.verdict)}</span>
          <span>${claim.label}</span>
        </span>`,
    )}
  </div>`;
}

function renderReviewGateFooter(
  host: NativeInteractiveCardHost,
  card: InteractiveReviewGateCard,
  openTarget: InteractiveCardTarget,
) {
  return html`<div class="footer">
    <div class="actions">
      ${card.actions.map((action) => {
        const btnCls =
          action.tone === 'primary'
            ? 'btn btn--dispatch'
            : action.tone === 'danger'
              ? 'btn btn--danger'
              : 'btn';
        return html`<button
          type="button"
          class=${btnCls}
          data-testid="interactive-gate-action"
          data-action-id=${action.id}
          title=${action.description ?? ''}
          ?disabled=${host.locked}
          @click=${() => void host.submitReviewGateAction(card, action)}
        >
          ${host.submitting ? 'Sending…' : action.label}
        </button>`;
      })}
      ${renderOpenTargetButton(host, card, openTarget, 'Open evidence', 'interactive-gate-open')}
      <button
        type="button"
        class="btn btn--ghost"
        data-testid="interactive-card-dismiss"
        ?disabled=${host.submitting}
        @click=${() => host.dismiss(card)}
      >
        Dismiss
      </button>
    </div>
    ${host.disabled && host.disabledReason
      ? html`<span class="muted">${host.disabledReason}</span>`
      : nothing}
  </div>`;
}

export function renderReviewGateCard(
  host: NativeInteractiveCardHost,
  card: InteractiveReviewGateCard,
) {
  const openTarget = resolveReviewGateOpenTarget(card);
  const primaryAction = card.actions.find((action) => action.tone === 'primary');
  return html`<section
    class="card"
    data-testid="native-interactive-card"
    data-card-kind="review-gate"
    data-card-phase="open"
    aria-label=${card.title}
  >
    <div class="header">
      <div class="header-main">
        <div class="eyebrow-row">
          <span class="pill">Review Gate</span>
          <span class="pill pill--muted">${card.runId}</span>
          ${card.ticket ? html`<span class="pill pill--badge">${card.ticket}</span>` : nothing}
          ${card.costLabel
            ? html`<span class="pill pill--badge" data-testid="interactive-gate-cost"
                >${card.costLabel}</span
              >`
            : nothing}
          ${card.statusBadge
            ? html`<span class="pill pill--warn" data-testid="interactive-gate-status"
                >${card.statusBadge}</span
              >`
            : nothing}
        </div>
        <h4 class="title">${card.title}</h4>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
      </div>
    </div>

    ${renderReviewGateClaims(card)}
    ${card.media?.length
      ? renderMediaStrip(host, card.media, {
          bundleDigest: card.bundleDigest,
          decisionId: card.decisionId,
        })
      : nothing}

    <voice-field .subject=${`${host.cardKey}:${card.id}`} ?disabled=${host.locked}
      ><input
        type="text"
        class="custom-input"
        data-testid="interactive-gate-note"
        aria-label="Optional review gate note"
        placeholder="Optional note for Co-Pilot…"
        .value=${host.gateNote}
        ?disabled=${host.locked}
        @input=${(event: Event) => {
          host.gateNote = (event.target as HTMLInputElement).value;
          host.error = '';
        }}
        @keydown=${primaryAction
          ? submitOnEnter(host, () => host.submitReviewGateAction(card, primaryAction))
          : nothing}
    /></voice-field>

    ${renderCardLinks(host, card, card.links)}
    ${host.error ? html`<div class="error" role="alert">${host.error}</div>` : nothing}
    ${renderReviewGateFooter(host, card, openTarget)} ${renderMediaLightbox(host)}
  </section>`;
}

export function renderConfirmCard(host: NativeInteractiveCardHost, card: InteractiveConfirmCard) {
  const severity = card.severity ?? 'info';
  const { confirmText, cancelText } = resolveConfirmCardLabels(card);
  const severityPillCls =
    severity === 'destructive'
      ? 'pill pill--fail'
      : severity === 'warning'
        ? 'pill pill--warn'
        : 'pill';
  const confirmBtnCls = severity === 'destructive' ? 'btn btn--danger' : 'btn btn--primary';

  return html`<section
    class="card card--confirm-${severity}"
    data-testid="native-interactive-card"
    data-card-kind="confirm"
    data-card-severity=${severity}
    data-card-phase="open"
    aria-label=${card.title}
  >
    <div class="header">
      <div class="header-main">
        <div class="eyebrow-row">
          <span class="pill">Confirm</span>
          <span class=${severityPillCls} data-testid="interactive-confirm-severity"
            >${severity}</span
          >
        </div>
        <h4 class="title">${card.title}</h4>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
      </div>
    </div>

    ${card.steps?.length
      ? html`<ol class="confirm-steps" data-testid="interactive-confirm-steps">
          ${card.steps.map(
            (step, idx) =>
              html`<li class="confirm-step">
                <span class="confirm-step-num" aria-hidden="true">${idx + 1}</span>
                <span>${step}</span>
              </li>`,
          )}
        </ol>`
      : nothing}
    ${card.allowEdit
      ? html`<voice-field .subject=${`${host.cardKey}:${card.id}`} ?disabled=${host.locked}
          ><input
            type="text"
            class="custom-input"
            data-testid="interactive-confirm-note"
            aria-label="Optional note or modification"
            placeholder="Optional note or modification…"
            .value=${host.confirmNote}
            ?disabled=${host.locked}
            @input=${(event: Event) => {
              host.confirmNote = (event.target as HTMLInputElement).value;
              host.error = '';
            }}
            @keydown=${submitOnEnter(host, () => host.submitConfirm(card, 'confirm'))}
        /></voice-field>`
      : nothing}
    ${renderCardLinks(host, card, card.links)}
    ${host.error ? html`<div class="error" role="alert">${host.error}</div>` : nothing}

    <div class="footer">
      <div class="actions">
        <button
          type="button"
          class=${confirmBtnCls}
          data-testid="interactive-confirm-accept"
          ?disabled=${host.locked}
          @click=${() => void host.submitConfirm(card, 'confirm')}
        >
          ${host.submitting ? 'Sending…' : confirmText}
        </button>
        <button
          type="button"
          class="btn"
          data-testid="interactive-confirm-cancel"
          ?disabled=${host.locked}
          @click=${() => void host.submitConfirm(card, 'cancel')}
        >
          ${cancelText}
        </button>
        <button
          type="button"
          class="btn btn--ghost"
          data-testid="interactive-card-dismiss"
          ?disabled=${host.submitting}
          @click=${() => host.dismiss(card)}
        >
          Dismiss
        </button>
      </div>
      ${host.disabled && host.disabledReason
        ? html`<span class="muted">${host.disabledReason}</span>`
        : nothing}
    </div>
  </section>`;
}
