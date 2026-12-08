import { html, nothing, type TemplateResult } from 'lit';

import type {
  BacklogItem,
  BacklogUpdateInput,
  ProjectConfig,
  SlotStatus,
  WorkerTemplateOption,
} from '@farmslot/protocol';

import { projectPrepareProfiles } from '../dispatch/dispatch-wizard-draft.js';
import type {
  DispatchConfigChangeDetail,
  DispatchConfigEditorControls,
} from '../shared/dispatch-config-editor.js';
import type { SlotChoiceChangeDetail } from '../shared/slot-choice-list.js';

export const WORK_GRAPH_DISPATCH_CONFIG_CONTROLS: DispatchConfigEditorControls = {
  template: true,
  runnerModelEffort: true,
  prepareProfile: true,
  interactiveProfile: true,
  publicationReviews: true,
  explicitModeFallback: true,
};

export interface WorkGraphDispatchConfigModalOptions {
  item: BacklogItem;
  disabled: boolean;
  commandsReady: boolean;
  configError: string;
  slotOptions: SlotStatus[];
  templateOptions: WorkerTemplateOption[];
  templateState: { loading: boolean; error: string };
  projectConfigs: ProjectConfig[];
  onClose: () => void;
  onDispatchConfigChange: (detail: DispatchConfigChangeDetail) => void;
  onUpdateBacklog: (patch: BacklogUpdateInput) => void;
}

export function renderWorkGraphDispatchConfigModal(
  options: WorkGraphDispatchConfigModalOptions,
): TemplateResult {
  const { item, disabled, commandsReady } = options;
  return html`
    <div
      class="modal-backdrop"
      @click=${(event: MouseEvent) => {
        if (event.target === event.currentTarget) options.onClose();
      }}
    >
      <section
        class="dispatch-config-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Edit dispatch config"
      >
        <header>
          <div>
            <h3>Dispatch config</h3>
            <p class="detail-muted">Changes save immediately to the linked backlog item.</p>
          </div>
          <button class="secondary" type="button" @click=${options.onClose}>Close</button>
        </header>
        ${options.configError
          ? html`<div class="config-error">${options.configError}</div>`
          : nothing}
        <dispatch-config-editor
          .project=${item.project}
          .flowType=${item.flowType}
          .runner=${item.runner ?? ''}
          .model=${item.model ?? ''}
          .effort=${item.effort ?? ''}
          .mode=${item.mode ?? ''}
          .devInteractiveProfile=${item.devInteractiveProfile ?? ''}
          .taskTemplate=${item.taskTemplate ?? null}
          .templateOptions=${options.templateOptions}
          .prepareProfile=${item.prepareProfile ?? ''}
          .prepareProfiles=${projectPrepareProfiles(options.projectConfigs, item.project)}
          .reviewSequence=${item.reviewSequence ?? []}
          .controls=${WORK_GRAPH_DISPATCH_CONFIG_CONTROLS}
          .disabled=${disabled}
          @dispatch-config-change=${(event: CustomEvent<DispatchConfigChangeDetail>) =>
            options.onDispatchConfigChange(event.detail)}
        ></dispatch-config-editor>
        ${options.templateState.loading
          ? html`<div class="detail-muted">Loading task templates...</div>`
          : nothing}
        ${options.templateState.error
          ? html`<div class="config-error">${options.templateState.error}</div>`
          : nothing}
        <div class="config-grid">
          <label class="config-field">
            <span>Priority</span>
            <input
              type="number"
              min="1"
              .value=${String(item.priority)}
              ?disabled=${!commandsReady || disabled}
              @change=${(event: Event) =>
                options.onUpdateBacklog({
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
                options.onUpdateBacklog({
                  autoDispatch: (event.target as HTMLInputElement).checked,
                })}
            />
            <span>
              Auto-enqueue when ready
              <small>
                When dependencies are satisfied, the graph scheduler may add this backlog item to
                the dispatch queue. Turn off to require manual scheduling.
              </small>
            </span>
          </label>
        </div>
        <div class="slot-picker">
          <div>
            <div class="detail-label">Allowed slots</div>
            <div class="detail-muted">Filtered by the global project and machine selectors.</div>
          </div>
          <slot-choice-list
            .project=${item.project}
            .slots=${options.slotOptions}
            .selectedSlots=${item.allowedSlots ?? []}
            .disabled=${disabled}
            @slot-choice-change=${(event: CustomEvent<SlotChoiceChangeDetail>) =>
              options.onUpdateBacklog({ allowedSlots: event.detail.allowedSlots })}
          ></slot-choice-list>
        </div>
      </section>
    </div>
  `;
}
