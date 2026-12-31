import { html, nothing } from 'lit';

import type { InteractiveDispatchCard } from '@farmslot/protocol';
import { createSeededDispatchPicker } from '@farmslot/review-dispatch';

import '../../shared/voice-field.js';

import { navigateHash } from '../../../utils/url-state.js';
import type { SleekSelectChangeDetail } from '../../shared/sleek-select.js';

import {
  buildDispatchSelection,
  buildFlowOptions,
  buildFullDispatchHash,
  buildMachineOptions,
  buildProjectOptions,
  buildSlotOptions,
  evaluateDispatchCardRunCreate,
  shouldClearSlotForMachine,
  shouldClearSlotForProject,
} from './native-interactive-card-dispatch-model.js';
import { submitOnEnter } from './native-interactive-card-keyboard.js';
import { renderCardLinks } from './native-interactive-card-shared-renderers.js';
import type {
  DispatchCardEvaluation,
  NativeInteractiveCardHost,
} from './native-interactive-card-types.js';

function handleOpenFullDispatchClick(event: MouseEvent, hash: string): void {
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.button !== 0 ||
    typeof location === 'undefined'
  ) {
    return;
  }
  event.preventDefault();
  navigateHash(hash);
}

function renderDispatchHeaderBadges(host: NativeInteractiveCardHost) {
  return html`
    <span class="pill">Dispatch</span>
    ${host.transport
      ? html`<span
          class="pill pill--badge"
          data-testid="dispatch-card-transport"
          data-transport=${host.transport}
        >
          ${host.transport === 'native' ? 'Chat' : 'Terminal'}
        </span>`
      : nothing}
    ${host.executionTemplateId
      ? html`<span class="pill pill--badge" data-testid="dispatch-card-template">
          Template: ${host.executionTemplateId}
        </span>`
      : nothing}
    ${host.qaProfileId
      ? html`<span class="pill pill--badge" data-testid="dispatch-card-qa-profile">
          QA: ${host.qaProfileId}
        </span>`
      : nothing}
  `;
}

function renderDispatchFields(host: NativeInteractiveCardHost, card: InteractiveDispatchCard) {
  const projectOptions = buildProjectOptions(host.project, host.fleet, host.projects);
  const machineOptions = buildMachineOptions(host.machine, host.project, host.fleet);
  const slotOptions = buildSlotOptions(host.targetSlot, host.project, host.machine, host.fleet);

  return html`<div class="dispatch-grid">
    <label class="field">
      <span class="field-label">Project</span>
      <sleek-select
        compact
        searchable
        mode="popover"
        heading="Project"
        placeholder="Select project…"
        searchPlaceholder="Filter projects…"
        aria-label="Project"
        data-testid="dispatch-card-project"
        .options=${projectOptions}
        .value=${host.project}
        ?disabled=${host.locked}
        @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
          const nextProject = event.detail.value;
          host.project = nextProject;
          if (shouldClearSlotForProject(host.targetSlot, nextProject, host.fleet)) {
            host.targetSlot = '';
          }
          host.error = '';
        }}
      ></sleek-select>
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
          const nextFlow = event.detail.value;
          host.flow = nextFlow;
          if (nextFlow !== 'qa') {
            host.qaProfileId = '';
          } else if (!host.qaProfileId && card.qaProfileId) {
            host.qaProfileId = card.qaProfileId;
          }
          host.error = '';
        }}
      ></sleek-select>
    </label>
    <label class="field field--wide">
      <span class="field-label">Task / Ticket / PR</span>
      <voice-field .subject=${`${host.cardKey}:${card.id}`} ?disabled=${host.locked}
        ><input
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
          @keydown=${submitOnEnter(host, () => host.confirmDispatchInChat(card))}
      /></voice-field>
    </label>
    <label class="field">
      <span class="field-label">Machine (optional)</span>
      <sleek-select
        compact
        searchable
        mode="popover"
        heading="Machine"
        placeholder="Any machine"
        searchPlaceholder="Filter machines…"
        aria-label="Machine"
        data-testid="dispatch-card-machine"
        .options=${machineOptions}
        .value=${host.machine}
        ?disabled=${host.locked}
        @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
          const nextMachine = event.detail.value;
          host.machine = nextMachine;
          if (shouldClearSlotForMachine(host.targetSlot, nextMachine, host.fleet)) {
            host.targetSlot = '';
          }
          host.error = '';
        }}
      ></sleek-select>
    </label>
    <label class="field">
      <span class="field-label">Slot (optional)</span>
      <sleek-select
        compact
        searchable
        mode="popover"
        heading="Slot"
        placeholder="Auto-select slot"
        searchPlaceholder="Filter slots…"
        aria-label="Slot"
        data-testid="dispatch-card-slot"
        .options=${slotOptions}
        .value=${host.targetSlot}
        ?disabled=${host.locked}
        @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
          host.targetSlot = event.detail.value;
          host.error = '';
        }}
      ></sleek-select>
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
  const selection = buildDispatchSelection(host);
  const fullDispatchHash = buildFullDispatchHash(selection);
  const showDirectDispatch = card.allowDirectDispatch !== false && Boolean(host.onDispatch);
  const directEval = showDirectDispatch ? evaluateDispatchCardRunCreate(selection) : null;

  return html`<section
    class="card"
    data-testid="native-interactive-card"
    data-card-kind="dispatch"
    data-card-phase="open"
    aria-label=${card.title}
  >
    <div class="header">
      <div class="header-main">
        <div class="eyebrow-row">${renderDispatchHeaderBadges(host)}</div>
        <h4 class="title">${card.title}</h4>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
      </div>
      <a
        class="full-dispatch-link"
        data-testid="interactive-card-open-dispatch"
        href=${fullDispatchHash}
        @click=${(event: MouseEvent) => handleOpenFullDispatchClick(event, fullDispatchHash)}
      >
        Open in full Dispatch ↗
      </a>
    </div>

    ${renderDispatchFields(host, card)}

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
