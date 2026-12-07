import { html, nothing } from 'lit';

import type { BacklogItem } from '@farmslot/protocol';
import { resolveReviewDispatchDefaults } from '@farmslot/review-dispatch';

import { projectPrepareProfiles } from '../../dispatch/dispatch-wizard-draft.js';
import type { DispatchConfigChangeDetail } from '../../shared/dispatch-config-editor.js';
import { summarizeBacklogDispatchConfig } from '../../shared/dispatch-config-summary.js';
import type { SlotChoiceChangeDetail } from '../../shared/slot-choice-list.js';
import { canEditBacklogDispatchForUi } from '../backlog-panel-model.js';

import {
  setDispatchConfigOpen,
  templateOptionsForItem,
  templateOptionsStateForItem,
  updateDispatchConfig,
  updateDispatchConfigFromEditor,
} from './dispatch-config-controller.js';
import { metadataDraftForItem } from './draft-state.js';
import { dispatchSlotOptionsForItem, reviewLineagesForSourceRef } from './query-selectors.js';
import { BACKLOG_DISPATCH_CONFIG_CONTROLS, type BacklogPanelHost } from './types.js';

export function renderDispatchConfigSummary(
  host: BacklogPanelHost,
  item: BacklogItem,
  compact = false,
  force = false,
) {
  const summary = summarizeBacklogDispatchConfig(item);
  if (!summary.visible && !force) return nothing;
  const chips = compact
    ? summary.chips.filter((chip) => chip.label !== 'default effort').slice(0, 4)
    : summary.chips;
  const meta = compact ? summary.meta.filter((entry) => entry.label === 'Slots') : summary.meta;
  const commandsReady = host._backlogQuery.ready;
  return html`<div class="dispatch-config-summary" data-testid="backlog-dispatch-config-summary">
    <div class="dispatch-config-head">
      <div class="field-label">Dispatch config</div>
      ${compact
        ? nothing
        : html`<button
            class="secondary"
            type="button"
            ?disabled=${!commandsReady ||
            host._dispatchConfigBusy === item.id ||
            !canEditBacklogDispatchForUi(item)}
            @click=${() => setDispatchConfigOpen(host, true)}
          >
            Edit dispatch config
          </button>`}
    </div>
    <div class="dispatch-chip-row">
      ${chips.map(
        (chip) =>
          html`<span
            class="dispatch-chip ${chip.tone === 'default' ? '' : chip.tone}"
            title=${chip.title ?? chip.label}
            >${chip.label}</span
          >`,
      )}
    </div>
    ${meta.length
      ? html`<div class="dispatch-meta-grid">
          ${meta.map(
            (entry) =>
              html`<div class="dispatch-meta-cell">
                <div class="dispatch-meta-label">${entry.label}</div>
                <div class="dispatch-meta-value">${entry.value}</div>
              </div>`,
          )}
        </div>`
      : nothing}
    ${!compact && summary.reviewSteps.length
      ? html`<div class="dispatch-meta-cell">
          <div class="dispatch-meta-label">Review pipeline</div>
          <div class="dispatch-review-pipeline">
            ${summary.reviewSteps.map(
              (step) =>
                html`<span
                  class="dispatch-review-segment"
                  title=${`${step.label}: ${step.runner}${step.detail ? ` / ${step.detail}` : ''}`}
                ></span>`,
            )}
            <span class="dispatch-review-label">
              ${summary.reviewSteps
                .map((step) => `${step.runner}${step.detail ? ` / ${step.detail}` : ''}`)
                .join(' -> ')}
            </span>
          </div>
        </div>`
      : nothing}
  </div>`;
}

export function renderDispatchConfigEditor(
  host: BacklogPanelHost,
  item: BacklogItem,
  disabled: boolean,
  templateState = templateOptionsStateForItem(host, item),
) {
  return html`
    <dispatch-config-editor
      .project=${item.project}
      .flowType=${item.flowType}
      .runner=${item.runner ?? ''}
      .model=${item.model ?? ''}
      .effort=${item.effort ?? ''}
      .mode=${item.mode ?? ''}
      .devInteractiveProfile=${item.devInteractiveProfile ?? ''}
      .taskTemplate=${item.taskTemplate ?? null}
      .selectedTaskTemplateFileName=${item.taskTemplate?.fileName ?? ''}
      .templateOptions=${templateOptionsForItem(host, item)}
      .prepareProfile=${item.prepareProfile ?? ''}
      .prepareProfiles=${projectPrepareProfiles(host._configProjectConfigs, item.project)}
      .reviewLineages=${reviewLineagesForSourceRef(item.sourceRef)}
      .reviewDefaults=${resolveReviewDispatchDefaults(
        host._configProjectConfigs.find((project) => project.name === item.project),
        'review-pr',
      )}
      .reviewSequence=${item.reviewSequence ?? []}
      .reviewSequenceContext=${item.reviewSequenceContext}
      .reviewMode=${item.reviewMode ?? 'cold'}
      .reviewContext=${item.reviewContext}
      .waitPolicy=${item.waitPolicy ?? ''}
      .controls=${BACKLOG_DISPATCH_CONFIG_CONTROLS}
      .disabled=${disabled}
      @dispatch-config-change=${(event: CustomEvent<DispatchConfigChangeDetail>) =>
        void updateDispatchConfigFromEditor(host, item, event.detail)}
    ></dispatch-config-editor>
    ${templateState.loading ? html`<div class="muted">Loading task templates...</div>` : nothing}
    ${templateState.error ? html`<div class="error">${templateState.error}</div>` : nothing}
  `;
}

export function renderDispatchConfigModal(host: BacklogPanelHost, item: BacklogItem) {
  if (!host._dispatchConfigOpen || !canEditBacklogDispatchForUi(item)) return nothing;
  const commandsReady = host._backlogQuery.ready;
  const disabled =
    !commandsReady || host._dispatchConfigBusy === item.id || !canEditBacklogDispatchForUi(item);
  const templateState = templateOptionsStateForItem(host, item);
  return html`
    <div
      class="modal-backdrop"
      @click=${(event: MouseEvent) => {
        if (event.target === event.currentTarget) setDispatchConfigOpen(host, false);
      }}
    >
      <section
        class="dispatch-config-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Edit backlog dispatch config"
      >
        <header>
          <div>
            <h3>Dispatch config</h3>
            <p class="muted">Edits save to this backlog item and are used from Work Graphs too.</p>
          </div>
          <button
            class="secondary"
            type="button"
            @click=${() => setDispatchConfigOpen(host, false)}
          >
            Close
          </button>
        </header>
        ${host._dispatchConfigError
          ? html`<div class="error">${host._dispatchConfigError}</div>`
          : nothing}
        ${renderDispatchConfigEditor(host, item, disabled, templateState)}
        <div class="config-grid">
          <label class="config-field">
            <span>Priority</span>
            <input
              type="number"
              min="1"
              .value=${String(item.priority)}
              ?disabled=${!commandsReady || disabled}
              @change=${(event: Event) =>
                void updateDispatchConfig(host, item, {
                  priority: Number((event.target as HTMLInputElement).value),
                })}
            />
          </label>
          <label class="config-check">
            <input
              type="checkbox"
              .checked=${item.autoDispatch !== false}
              ?disabled=${!commandsReady || disabled}
              @change=${(event: Event) =>
                void updateDispatchConfig(host, item, {
                  autoDispatch: (event.target as HTMLInputElement).checked,
                })}
            />
            <span>
              Dispatch when ready
              <small>
                Graph-linked items use this when dependencies are satisfied. Standalone backlog
                items still enter the dispatch queue from the Dispatch button.
              </small>
            </span>
          </label>
        </div>
        <div class="slot-picker">
          <div>
            <div class="field-label">Allowed slots</div>
            <div class="muted">Filtered by the global project and machine selectors.</div>
          </div>
          <slot-choice-list
            .project=${item.project}
            .slots=${dispatchSlotOptionsForItem(host, item)}
            .selectedSlots=${item.allowedSlots ?? []}
            .disabled=${disabled}
            @slot-choice-change=${(event: CustomEvent<SlotChoiceChangeDetail>) =>
              void updateDispatchConfig(host, item, { allowedSlots: event.detail.allowedSlots })}
          ></slot-choice-list>
        </div>
      </section>
    </div>
  `;
}

export function renderEditDispatchConfig(host: BacklogPanelHost, item: BacklogItem) {
  const draft = metadataDraftForItem(host, item);
  const scopeChanged = draft.project.trim() !== item.project || draft.flowType !== item.flowType;
  const disabled =
    !host._backlogQuery.ready || host._dispatchConfigBusy === item.id || scopeChanged;
  return html`<section class="form-section" aria-label="Edit dispatch config">
    <div class="field-label">Dispatch config</div>
    <div class="muted">
      ${scopeChanged
        ? 'Save the project or flow change before editing its dispatch configuration.'
        : 'Dispatch configuration changes save immediately.'}
    </div>
    ${host._dispatchConfigError
      ? html`<div class="error">${host._dispatchConfigError}</div>`
      : nothing}
    ${renderDispatchConfigEditor(host, item, disabled)}
    <div class="slot-picker">
      <div>
        <div class="field-label">Allowed slots</div>
        <div class="muted">Filtered by the global project and machine selectors.</div>
      </div>
      <slot-choice-list
        .project=${item.project}
        .slots=${dispatchSlotOptionsForItem(host, item)}
        .selectedSlots=${item.allowedSlots ?? []}
        .disabled=${disabled}
        @slot-choice-change=${(event: CustomEvent<SlotChoiceChangeDetail>) =>
          void updateDispatchConfig(host, item, { allowedSlots: event.detail.allowedSlots })}
      ></slot-choice-list>
    </div>
  </section>`;
}
