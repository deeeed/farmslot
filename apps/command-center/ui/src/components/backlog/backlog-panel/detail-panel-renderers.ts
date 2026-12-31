import { html, nothing } from 'lit';

import type { BacklogItem } from '@farmslot/protocol';

import { linkedRunForBacklogItem } from '../../shared/linked-run-model.js';
import { renderPlanningBadge, renderTagChips } from '../../shared/planning-badges.js';
import {
  canArchiveBacklogItemForUi,
  canDeleteBacklogItemForUi,
  canDequeueBacklogItemForUi,
  canEditBacklogDispatchForUi,
  canMarkReadyBacklogItemForUi,
  canRestoreBacklogItemForUi,
  showsBacklogCleanupActionsForUi,
} from '../backlog-panel-model.js';

import {
  renderDispatchConfigSummary,
  renderEditDispatchConfig,
} from './dispatch-config-renderers.js';
import {
  launchPlanDirty,
  metadataDirty,
  metadataDraftForItem,
  updateMetadataDraft,
} from './draft-state.js';
import {
  confirmCleanupClass,
  confirmCleanupLabel,
  dequeueItem,
  enqueueItem,
  markReady,
  requestArchive,
  requestDelete,
  saveLaunchPlan,
  saveMetadata,
} from './item-actions-controller.js';
import { renderLaunchPlanEditor, renderLaunchPlanSummary } from './launch-plan-renderers.js';
import { renderMetadataEditor } from './metadata-editor-renderer.js';
import { getSelectedItem } from './query-selectors.js';
import { setRunnerPickerOpen } from './refinement-controller.js';
import { renderSpecAttachment, renderSpecViewerModal } from './spec-and-refinement-renderers.js';
import { setSelectedItemMode } from './sync-controller.js';
import { type BacklogDetailMode, type BacklogPanelHost, slotsText } from './types.js';
import { dispatchHash, workGraphHash } from './url-state.js';

export function renderCleanupActions(host: BacklogPanelHost, item: BacklogItem) {
  if (!showsBacklogCleanupActionsForUi(item)) return nothing;
  const busy = host._busy.endsWith(item.id);
  const commandsReady = host._backlogQuery.ready;
  return html`<div class="detail-cleanup" data-testid="backlog-cleanup-actions">
    <span class="field-label">Cleanup</span>
    <div class="actions">
      ${canArchiveBacklogItemForUi(item)
        ? html`<button
            class=${confirmCleanupClass(host, 'archive', item.id, 'secondary')}
            type="button"
            ?disabled=${!commandsReady || busy}
            title="Hide from the default backlog list without deleting history"
            @click=${() => requestArchive(host, item)}
          >
            ${confirmCleanupLabel(host, 'archive', item.id, 'Archive', 'Archive?')}
          </button>`
        : nothing}
      ${canRestoreBacklogItemForUi(item)
        ? html`<button
            class="secondary"
            type="button"
            ?disabled=${!commandsReady || busy}
            title="Return this item to ready for another dispatch"
            @click=${() => void markReady(host, item)}
          >
            Restore to ready
          </button>`
        : nothing}
      ${canDeleteBacklogItemForUi(item)
        ? html`<button
            class=${confirmCleanupClass(host, 'delete', item.id, 'danger')}
            type="button"
            ?disabled=${!commandsReady || busy}
            title=${item.workGraphId
              ? 'Detach from the work graph before deleting'
              : 'Permanently remove this backlog item'}
            @click=${() => requestDelete(host, item)}
          >
            ${confirmCleanupLabel(host, 'delete', item.id, 'Delete', 'Delete?')}
          </button>`
        : nothing}
    </div>
  </div>`;
}

function renderRefineButton(host: BacklogPanelHost, item: BacklogItem) {
  const itemBusy = host._busy.endsWith(item.id);
  return html`<button
    class="secondary"
    data-testid="backlog-refine-open-picker"
    type="button"
    title="Choose a runner/model, then launch or reopen the refinement session (Farmslot Chat or CLI Terminal) for this backlog item."
    ?disabled=${!host._backlogQuery.ready || item.status === 'archived' || itemBusy}
    @click=${() => setRunnerPickerOpen(host, true)}
  >
    Refine with runner
  </button>`;
}

function renderEditActionButtons(host: BacklogPanelHost, item: BacklogItem) {
  const commandsReady = host._backlogQuery.ready;
  const itemBusy = host._busy.endsWith(item.id);
  const showEditDelete = !showsBacklogCleanupActionsForUi(item) && canDeleteBacklogItemForUi(item);
  return html`<button
      class="secondary"
      ?disabled=${!commandsReady || itemBusy || !metadataDirty(host, item)}
      @click=${() => void saveMetadata(host, item)}
    >
      Save item
    </button>
    ${canEditBacklogDispatchForUi(item)
      ? html`<button
          class="secondary"
          ?disabled=${!commandsReady || itemBusy || !launchPlanDirty(host, item)}
          @click=${() => void saveLaunchPlan(host, item)}
        >
          Save launch plan
        </button>`
      : nothing}
    ${showEditDelete
      ? html`<button
          class=${confirmCleanupClass(host, 'delete', item.id, 'danger')}
          ?disabled=${!commandsReady || itemBusy}
          @click=${() => requestDelete(host, item)}
        >
          ${confirmCleanupLabel(host, 'delete', item.id, 'Delete', 'Delete?')}
        </button>`
      : nothing}`;
}

function renderDispatchActionButtons(host: BacklogPanelHost, item: BacklogItem) {
  const commandsReady = host._backlogQuery.ready;
  const itemBusy = host._busy.endsWith(item.id);
  const canDequeue = canDequeueBacklogItemForUi(item);
  return html`${canMarkReadyBacklogItemForUi(item)
      ? html`<button
          ?disabled=${!commandsReady || itemBusy}
          @click=${() => void markReady(host, item)}
        >
          Mark ready
        </button>`
      : html`<span class=${`action-state ${item.status === 'ready' ? 'ready' : ''}`}
          >${item.status === 'ready' ? 'Ready' : item.status}</span
        >`}
    <button
      class="primary-action"
      ?disabled=${!commandsReady ||
      (Boolean(item.workGraphId) && !host._graphsQuery.ready) ||
      item.status !== 'ready' ||
      itemBusy}
      @click=${() => void enqueueItem(host, item)}
      title=${item.workGraphId
        ? 'Dispatch this linked backlog item through its WorkGraph so dependency state and graph run metadata stay intact.'
        : 'Enqueue this ready backlog item directly.'}
    >
      ${item.workGraphId ? 'Dispatch' : 'Enqueue'}
    </button>
    <button
      class="secondary"
      ?disabled=${!commandsReady || !canDequeue || itemBusy}
      @click=${() => void dequeueItem(host, item)}
    >
      Dequeue
    </button>
    ${canDequeue
      ? html`<a class="badge-link" href=${dispatchHash(item)}>Open dispatch queue</a>`
      : nothing}`;
}

export function renderItemActionButtons(
  host: BacklogPanelHost,
  item: BacklogItem,
  mode: BacklogDetailMode,
) {
  const hideDispatchActions = item.status === 'done' || item.status === 'archived';
  const editActions = mode === 'edit' ? renderEditActionButtons(host, item) : nothing;
  const refineButton = renderRefineButton(host, item);
  if (hideDispatchActions) {
    return html`<div class="actions">${editActions}${refineButton}</div>`;
  }
  return html`<div class="actions">
    ${editActions} ${refineButton} ${renderDispatchActionButtons(host, item)}
  </div>`;
}

function detailStatusTone(status: BacklogItem['status']): 'positive' | 'danger' | 'default' {
  if (status === 'ready') return 'positive';
  if (status === 'failed' || status === 'needs-attention') return 'danger';
  return 'default';
}

export function renderSelectedItemPanel(host: BacklogPanelHost) {
  const item = getSelectedItem(host);
  if (!item) {
    return html`<section class="detail-panel empty-detail" aria-label="Selected backlog item">
      <header>
        <div>
          <h2>No item selected</h2>
          <p class="muted">
            Select a backlog item to review its spec, dispatch config, notes, and actions.
          </p>
        </div>
      </header>
    </section>`;
  }
  const mode = host._selectedItemMode;
  const dispatchEditable = canEditBacklogDispatchForUi(item);
  return html`<section class="detail-panel" aria-label="Selected backlog item">
    <header class="detail-top">
      <div class="detail-title-row">
        <h2>${item.title}</h2>
        <button
          class="secondary detail-edit"
          type="button"
          @click=${() => setSelectedItemMode(host, mode === 'edit' ? 'view' : 'edit')}
        >
          ${mode === 'edit' ? 'Done' : 'Edit'}
        </button>
      </div>
      <p class="muted detail-meta">
        <strong class="item-ref">${item.sourceRef}</strong> · ${item.project} · ${item.flowType} ·
        ${item.sourceKind}
      </p>
      <div class="detail-badges">
        ${renderPlanningBadge(item.status, detailStatusTone(item.status))}${renderPlanningBadge(
          `p${item.priority}`,
        )}${renderPlanningBadge(slotsText(item))}${renderTagChips(item.tags)}${item.workGraphId
          ? html`<a class="badge-link" href=${workGraphHash(item)}>graph ${item.workGraphId}</a>`
          : nothing}
      </div>
    </header>
    ${renderCleanupActions(host, item)}
    ${item.lastDispatchError ? html`<div class="error">${item.lastDispatchError}</div>` : nothing}
    <linked-run-summary
      .run=${linkedRunForBacklogItem(host._runs, item)}
      label="Linked run"
    ></linked-run-summary>
    ${renderSpecAttachment(host, item)} ${renderLaunchPlanSummary(item)}
    ${mode === 'edit'
      ? renderMetadataEditor(
          host,
          metadataDraftForItem(host, item),
          (patch) => updateMetadataDraft(host, item, patch),
          'backlog-edit-metadata',
          !dispatchEditable,
          item.id,
        )
      : nothing}
    ${mode === 'edit' && dispatchEditable
      ? renderEditDispatchConfig(host, item)
      : renderDispatchConfigSummary(host, item, false, true)}
    ${mode === 'edit' && dispatchEditable ? renderLaunchPlanEditor(host, item.id, item) : nothing}
    ${mode === 'edit'
      ? nothing
      : html`<div>
          <div class="field-label">Agent notes</div>
          <pre class="notes-view">${item.notes || 'No notes.'}</pre>
        </div>`}
    ${renderItemActionButtons(host, item, mode)} ${renderSpecViewerModal(host, item)}
  </section>`;
}
