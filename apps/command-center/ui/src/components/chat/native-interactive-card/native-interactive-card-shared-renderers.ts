import { html, nothing, type TemplateResult } from 'lit';

import {
  type InteractiveCardLink,
  type InteractiveCardPhase,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveDispatchCard,
  type InteractiveVisualCard,
  type NativeInteractiveCard,
  resolveCommandCenterCardTarget,
} from '@farmslot/protocol';

import type { NativeInteractiveCardHost } from './native-interactive-card-types.js';

export function renderCardLinks(
  host: NativeInteractiveCardHost,
  card: NativeInteractiveCard,
  links?: readonly InteractiveCardLink[],
) {
  if (!links?.length) return nothing;
  return html`<div class="nav-links" data-testid="interactive-card-links">
    ${links.map((link) => {
      const hash = resolveCommandCenterCardTarget(link.target);
      return html`<a
        class="nav-link"
        data-testid="interactive-card-link"
        data-target-view=${link.target.view}
        href=${hash}
        @click=${(event: MouseEvent) => host.handleNavigateLink(event, card, link)}
      >
        <span class="nav-link-body">
          <span class="nav-link-label">${link.label}</span>
          ${link.description
            ? html`<span class="nav-link-desc">${link.description}</span>`
            : nothing}
        </span>
        <span class="nav-link-arrow" aria-hidden="true">→</span>
      </a>`;
    })}
  </div>`;
}

export function renderOpenTargetButton(
  host: NativeInteractiveCardHost,
  card: NativeInteractiveCard,
  target: InteractiveCardTarget | undefined,
  label: string,
  testId: string,
) {
  if (!target) return nothing;
  const hash = resolveCommandCenterCardTarget(target);
  const link: InteractiveCardLink = { label, target };
  return html`<a
    class="btn btn--primary open-target-link"
    data-testid=${testId}
    data-target-view=${target.view}
    href=${hash}
    @click=${(event: MouseEvent) => host.handleNavigateLink(event, card, link)}
  >
    ${label} →
  </a>`;
}

export function renderVisualCard(host: NativeInteractiveCardHost, card: InteractiveVisualCard) {
  return html`<visual-card-viewer
    .card=${card}
    .cardKey=${host.cardKey}
    .receipt=${host.effectiveReceipt}
    ?disabled=${host.disabled}
    .disabledReason=${host.disabledReason}
    ?submitting=${host.submitting}
    .error=${host.error}
    .onSendAnnotations=${(replyText: string, summary: string) =>
      host.emitSubmit({ card, replyText, summary })}
    .onDismiss=${() => host.dismiss(card)}
    .onNavigateLink=${(event: MouseEvent, link: InteractiveCardLink) =>
      host.handleNavigateLink(event, card, link)}
  ></visual-card-viewer>`;
}

function renderDispatchingReceipt(title: string, summary: string): TemplateResult {
  return html`<section
    class="card card--compact card--queued"
    data-testid="native-interactive-card-dispatching"
    data-card-phase="dispatching"
  >
    <div class="summary-row">
      <div class="eyebrow-row">
        <span class="pill pill--warn">Dispatching…</span>
        <strong class="title">${title}</strong>
      </div>
      <span class="summary-text">${summary}</span>
    </div>
    <span class="muted">Creating run — waiting for gateway confirmation…</span>
  </section>`;
}

function renderDispatchUncertainReceipt(
  title: string,
  summary: string,
  message?: string,
): TemplateResult {
  return html`<section
    class="card card--compact card--queued"
    data-testid="native-interactive-card-dispatch-uncertain"
    data-card-phase="dispatch-uncertain"
  >
    <div class="summary-row">
      <div class="eyebrow-row">
        <span class="pill pill--warn">Status unknown</span>
        <strong class="title">${title}</strong>
      </div>
      <a class="run-link" data-testid="interactive-card-runs-link" href="#sessions?kind=run">
        Check Runs
      </a>
    </div>
    <div class="summary-row">
      <span class="summary-text">${summary}</span>
    </div>
    <span class="muted">${message ?? 'Dispatch status unknown — check Runs before retrying'}</span>
  </section>`;
}

function renderDispatchedReceipt(
  host: NativeInteractiveCardHost,
  card: InteractiveDispatchCard,
  runId: string,
  summary: string,
): TemplateResult {
  return html`<section
    class="card card--compact card--dispatched"
    data-testid="native-interactive-card-dispatched"
    data-card-phase="dispatched"
  >
    <div class="summary-row">
      <div class="eyebrow-row">
        <span class="pill pill--ok">Dispatched</span>
        <strong class="title">${card.title}</strong>
      </div>
      <a
        class="run-link"
        data-testid="interactive-card-run-link"
        href=${`#sessions?kind=run&run=${encodeURIComponent(runId)}`}
      >
        Run ${runId}
      </a>
    </div>
    <div class="summary-row">
      <span class="summary-text">${summary}</span>
      ${!host.disabled && !host.localNotifiedChat
        ? html`<button
            type="button"
            class="btn"
            data-testid="interactive-card-notify-chat"
            ?disabled=${host.submitting}
            @click=${() => void host.notifyChatOfDispatchedRun(card, runId)}
          >
            Post run ID to chat
          </button>`
        : host.localNotifiedChat
          ? html`<span class="muted">Posted to chat</span>`
          : nothing}
    </div>
  </section>`;
}

function renderQueuedReceipt(title: string, summary: string): TemplateResult {
  return html`<section
    class="card card--compact card--queued"
    data-testid="native-interactive-card-queued"
    data-card-phase="queued"
  >
    <div class="summary-row">
      <div class="eyebrow-row">
        <span class="pill pill--warn">Queued</span>
        <strong class="title">${title}</strong>
      </div>
      <span class="summary-text">${summary}</span>
    </div>
    <span class="muted">Queued for next turn boundary — unlocks if cancelled or dropped.</span>
  </section>`;
}

function renderSimpleReceipt(
  cardClass: string,
  testId: string,
  phaseAttr: string,
  pillClass: string,
  pillLabel: string,
  title: string,
  trailing: TemplateResult,
): TemplateResult {
  return html`<section class=${cardClass} data-testid=${testId} data-card-phase=${phaseAttr}>
    <div class="summary-row">
      <div class="eyebrow-row">
        <span class=${pillClass}>${pillLabel}</span>
        <strong class="title">${title}</strong>
      </div>
      ${trailing}
    </div>
  </section>`;
}

export function renderReceiptPhaseCard(
  host: NativeInteractiveCardHost,
  card: NativeInteractiveCard,
  phase: InteractiveCardPhase,
  receipt: InteractiveCardReceipt | undefined,
): TemplateResult | null {
  if (phase === 'dispatching' && receipt?.phase === 'dispatching') {
    return renderDispatchingReceipt(card.title, receipt.summary);
  }
  if (phase === 'dispatch-uncertain' && receipt?.phase === 'dispatch-uncertain') {
    return renderDispatchUncertainReceipt(card.title, receipt.summary, receipt.message);
  }
  if (phase === 'dispatched' && receipt?.phase === 'dispatched' && card.kind === 'dispatch') {
    return renderDispatchedReceipt(host, card, receipt.runId, receipt.summary);
  }
  if (phase === 'queued' && receipt?.phase === 'queued') {
    return renderQueuedReceipt(card.title, receipt.summary);
  }
  if (phase === 'submitted' && receipt?.phase === 'submitted') {
    return renderSimpleReceipt(
      'card card--compact',
      'native-interactive-card-submitted',
      'submitted',
      'pill pill--ok',
      'Sent',
      card.title,
      html`<span class="summary-text">${receipt.summary}</span>`,
    );
  }
  if (phase === 'dismissed') {
    return renderSimpleReceipt(
      'card card--compact card--muted',
      'native-interactive-card-dismissed',
      'dismissed',
      'pill pill--muted',
      'Dismissed',
      card.title,
      html`<span class="muted">No action taken</span>`,
    );
  }
  if (phase === 'replaced') {
    return renderSimpleReceipt(
      'card card--compact card--muted',
      'native-interactive-card-replaced',
      'replaced',
      'pill pill--muted',
      'Replaced',
      card.title,
      html`<span class="muted">Superseded by a newer turn</span>`,
    );
  }
  return null;
}
