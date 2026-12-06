import { html, nothing } from 'lit';

import type { InteractiveDispatchCard } from '@farmslot/protocol';
import { createSeededDispatchPicker } from '@farmslot/review-dispatch';

import type { SleekSelectChangeDetail } from '../../shared/sleek-select.js';

import {
  buildDispatchSelection,
  buildFlowOptions,
  evaluateDispatchCardRunCreate,
} from './native-interactive-card-dispatch-model.js';
import { renderCardLinks } from './native-interactive-card-shared-renderers.js';
import type {
  DispatchCardEvaluation,
  NativeInteractiveCardHost,
} from './native-interactive-card-types.js';

function renderDispatchFields(host: NativeInteractiveCardHost) {
  return html`<div class="dispatch-grid">
    <label class="field">
      <span class="field-label">Project</span>
      <input
        type="text"
        class="field-input"
        data-testid="dispatch-card-project"
        placeholder="e.g. farmslot-farm"
        .value=${host.project}
        ?disabled=${host.locked}
        @input=${(event: Event) => {
          host.project = (event.target as HTMLInputElement).value;
          host.error = '';
        }}
      />
    </label>
    <label class="field">
      <span class="field-label">Flow</span>
      <sleek-select
        compact
        mode="popover"
        heading="Flow"
        aria-label="Flow"
        data-testid="dispatch-card-flow"
        .options=${buildFlowOptions(host.flow)}
        .value=${host.flow}
        ?disabled=${host.locked}
        @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
          host.flow = event.detail.value;
          host.error = '';
        }}
      ></sleek-select>
    </label>
    <label class="field field--wide">
      <span class="field-label">Task / Ticket / PR</span>
      <input
        type="text"
        class="field-input"
        data-testid="dispatch-card-task"
        placeholder="Ticket ID, PR #123, or task summary"
        .value=${host.task}
        ?disabled=${host.locked}
        @input=${(event: Event) => {
          host.task = (event.target as HTMLInputElement).value;
          host.error = '';
        }}
      />
    </label>
    <label class="field">
      <span class="field-label">Machine (optional)</span>
      <input
        type="text"
        class="field-input"
        data-testid="dispatch-card-machine"
        placeholder="Any machine"
        .value=${host.machine}
        ?disabled=${host.locked}
        @input=${(event: Event) => {
          host.machine = (event.target as HTMLInputElement).value;
          host.error = '';
        }}
      />
    </label>
    <label class="field">
      <span class="field-label">Slot (optional)</span>
      <input
        type="text"
        class="field-input"
        data-testid="dispatch-card-slot"
        placeholder="Auto-select slot"
        .value=${host.targetSlot}
        ?disabled=${host.locked}
        @input=${(event: Event) => {
          host.targetSlot = (event.target as HTMLInputElement).value;
          host.error = '';
        }}
      />
    </label>
  </div>`;
}

function renderDispatchFooter(
  host: NativeInteractiveCardHost,
  card: InteractiveDispatchCard,
  showDirectDispatch: boolean,
  directEval: DispatchCardEvaluation | null,
) {
  return html`<div class="footer">
    <div class="actions">
      <button
        type="button"
        class="btn btn--primary"
        data-testid="interactive-card-confirm-chat"
        ?disabled=${host.locked}
        @click=${() => void host.confirmDispatchInChat(card)}
      >
        ${host.submitting ? 'Sending…' : (card.submitLabel ?? 'Confirm in chat')}
      </button>
      ${showDirectDispatch
        ? html`<button
            type="button"
            class="btn btn--dispatch"
            data-testid="interactive-card-dispatch-now"
            ?disabled=${host.locked || !directEval?.ok}
            @click=${() => void host.triggerDirectDispatch(card)}
          >
            ${host.dispatching ? 'Dispatching…' : 'Dispatch now'}
          </button>`
        : nothing}
      <button
        type="button"
        class="btn btn--ghost"
        data-testid="interactive-card-dismiss"
        ?disabled=${host.submitting || host.dispatching}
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

export function renderDispatchCard(host: NativeInteractiveCardHost, card: InteractiveDispatchCard) {
  const picker =
    host.dispatchPicker ??
    (host.dispatchPicker = createSeededDispatchPicker(card, host.modelCatalog));
  const showDirectDispatch = card.allowDirectDispatch !== false && Boolean(host.onDispatch);
  const directEval = showDirectDispatch
    ? evaluateDispatchCardRunCreate(buildDispatchSelection(host))
    : null;

  return html`<section
    class="card"
    data-testid="native-interactive-card"
    data-card-kind="dispatch"
    data-card-phase="open"
    aria-label=${card.title}
  >
    <div class="header">
      <div class="header-main">
        <div class="eyebrow-row">
          <span class="pill">Dispatch</span>
        </div>
        <h4 class="title">${card.title}</h4>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
      </div>
    </div>

    ${renderDispatchFields(host)}

    <div class="picker-wrap">
      <review-dispatch-picker
        .viewModel=${picker}
        .review=${false}
        .discover=${host.discoverModels}
        ?disabled=${host.locked}
        @review-dispatch-change=${() => host.requestUpdate()}
      ></review-dispatch-picker>
    </div>

    ${renderCardLinks(host, card, card.links)}
    ${host.error ? html`<div class="error" role="alert">${host.error}</div>` : nothing}
    ${directEval && !directEval.ok && !host.locked
      ? html`<div class="muted" data-testid="interactive-card-dispatch-hint">
          ${directEval.reason}
        </div>`
      : nothing}
    ${renderDispatchFooter(host, card, showDirectDispatch, directEval)}
  </section>`;
}
