import { html, nothing } from 'lit';

import { resolveReviewDispatchDefaults } from '@farmslot/review-dispatch';

import { projectPrepareProfiles } from '../../dispatch/dispatch-wizard-draft.js';
import { templateOptionsRequestKey } from '../../dispatch/dispatch-wizard-template-options.js';
import type { DispatchConfigChangeDetail } from '../../shared/dispatch-config-editor.js';
import type { SlotSelectorChangeDetail } from '../../shared/slot-selector-modal.js';

import {
  createItem,
  setCreatePanelOpen,
  setSlotSelectorOpen,
  updateCreateMetadata,
} from './create-controller.js';
import {
  allowedSlotsFromDraft,
  createMetadataDraft,
  draftTitleForSubmit,
  setAllowedSlots,
  updateCreateDispatchConfig,
} from './draft-state.js';
import { renderLaunchPlanEditor } from './launch-plan-renderers.js';
import { renderAllowedSlotChips, renderMetadataEditor } from './metadata-editor-renderer.js';
import { reviewLineagesForSourceRef, slotOptionsForProject } from './query-selectors.js';
import { BACKLOG_DISPATCH_CONFIG_CONTROLS, type BacklogPanelHost, NEW_PLAN_KEY } from './types.js';

export function renderCreateForm(host: BacklogPanelHost) {
  const slotOptions = slotOptionsForProject(host, host._draftProject);
  const selectedSlots = allowedSlotsFromDraft(host) ?? [];
  const canCreate = Boolean(host._draftProject && draftTitleForSubmit(host));
  const templateKey = templateOptionsRequestKey(host._draftProject, host._draftFlow);
  const templateOptions = host._configTemplateOptions[templateKey] ?? [];
  const templateLoading = host._configTemplateOptionsLoading[templateKey] ?? false;
  const templateError = host._configTemplateOptionsError[templateKey] ?? '';
  const commandsReady = host._backlogQuery.ready;
  return html`<form @submit=${(event: Event) => void createItem(host, event)}>
    ${renderMetadataEditor(
      host,
      createMetadataDraft(host),
      (patch) => updateCreateMetadata(host, patch),
      'backlog-create-metadata',
    )}
    ${host._globalFilters.projects.length > 1 && !host._draftProject
      ? html`<span class="meta">
          Choose one owning project. The top-bar projects only filter the visible workspace.
        </span>`
      : nothing}
    <div class="slot-picker-field">
      <span class="field-label">Allowed slots</span>
      <div class="slot-picker-summary">
        <div class="badges">${renderAllowedSlotChips(selectedSlots)}</div>
        <button class="secondary" type="button" @click=${() => setSlotSelectorOpen(host, true)}>
          Choose
        </button>
      </div>
      <span class="meta">
        ${slotOptions.length} project slot${slotOptions.length === 1 ? '' : 's'} match the selected
        project.
      </span>
    </div>
    <section class="form-section" aria-label="Dispatch config">
      <div class="field-label">Dispatch config</div>
      <dispatch-config-editor
        .project=${host._draftProject}
        .flowType=${host._draftFlow}
        .runner=${host._draftDispatch.runner}
        .model=${host._draftDispatch.model}
        .effort=${host._draftDispatch.effort}
        .mode=${host._draftDispatch.mode}
        .devInteractiveProfile=${host._draftDispatch.devInteractiveProfile}
        .taskTemplate=${host._draftDispatch.taskTemplate}
        .selectedTaskTemplateFileName=${host._draftDispatch.taskTemplate?.fileName ?? ''}
        .templateOptions=${templateOptions}
        .prepareProfile=${host._draftDispatch.prepareProfile}
        .prepareProfiles=${projectPrepareProfiles(host._configProjectConfigs, host._draftProject)}
        .reviewLineages=${reviewLineagesForSourceRef(host._draftSourceRef)}
        .reviewDefaults=${resolveReviewDispatchDefaults(
          host._configProjectConfigs.find((project) => project.name === host._draftProject),
          'review-pr',
        )}
        .reviewSequence=${host._draftDispatch.reviewSequence}
        .reviewSequenceContext=${host._draftDispatch.reviewSequenceContext}
        .reviewMode=${host._draftDispatch.reviewMode ?? 'cold'}
        .reviewContext=${host._draftDispatch.reviewContext}
        .waitPolicy=${host._draftDispatch.waitPolicy || host.defaultWaitPolicy}
        .controls=${BACKLOG_DISPATCH_CONFIG_CONTROLS}
        .disabled=${!host._draftProject}
        @dispatch-config-change=${(event: CustomEvent<DispatchConfigChangeDetail>) =>
          updateCreateDispatchConfig(host, event.detail)}
      ></dispatch-config-editor>
      ${templateLoading ? html`<div class="muted">Loading task templates...</div>` : nothing}
      ${templateError ? html`<div class="error">${templateError}</div>` : nothing}
    </section>
    ${renderLaunchPlanEditor(host, NEW_PLAN_KEY)}
    <div class="actions" style="margin-top: 10px;">
      <button ?disabled=${!commandsReady || host._busy === 'create' || !canCreate}>Create</button>
    </div>
    <slot-selector-modal
      .open=${host._slotSelectorOpen}
      .slots=${host._slots}
      .selected=${selectedSlots}
      .filters=${host._globalFilters}
      .project=${host._draftProject}
      heading="Choose backlog dispatch slots"
      @slot-selector-change=${(event: CustomEvent<SlotSelectorChangeDetail>) =>
        setAllowedSlots(host, event)}
      @slot-selector-close=${() => setSlotSelectorOpen(host, false)}
    ></slot-selector-modal>
  </form>`;
}

export function renderCreatePanel(host: BacklogPanelHost) {
  if (!host._createPanelOpen) return nothing;
  return html`<section class="create-panel" aria-label="Add backlog item">
    <header>
      <div>
        <h2>Add backlog item</h2>
        <p class="muted">Direct backlog dispatch item.</p>
      </div>
      <button class="secondary" type="button" @click=${() => setCreatePanelOpen(host, false)}>
        Close
      </button>
    </header>
    ${renderCreateForm(host)}
  </section>`;
}
