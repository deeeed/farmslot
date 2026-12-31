import { html, nothing } from 'lit';

import type { RoadmapItem } from '@farmslot/protocol';
import { ROADMAP_ITEM_STAGES } from '@farmslot/protocol';

import '../../shared/voice-field.js';

import { renderPlanningBadge, renderTagChips } from '../../shared/planning-badges.js';
import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import { roadmapDeliveryBacklinks } from '../roadmap-panel-model.js';

import { renderProjectPicker, renderTargetProjectPicker } from './filters-and-create-renderers.js';
import { renderDeliveryBadge } from './inventory-renderers.js';
import {
  deleteSelectedRoadmapItem,
  refineSelectedRoadmapItem,
  saveSelectedRoadmapItem,
  setSelectedStage,
} from './mutations-controller.js';
import {
  renderDraftAttachmentSummary,
  renderGraphComposer,
  renderPromotionEditor,
  renderRefinementPromptPath,
} from './promotion-renderers.js';
import { openRunnerPicker, setEditorMode, setPromotionOpen } from './selection-controller.js';
import { getSelectedRoadmapItem } from './selection-model.js';
import type { RoadmapPanelHost } from './types.js';

function renderEditorModeButtons(host: RoadmapPanelHost) {
  return html`<button
    class="secondary"
    type="button"
    @click=${() => setEditorMode(host, host._editorMode === 'edit' ? 'view' : 'edit')}
  >
    ${host._editorMode === 'edit' ? 'Done' : 'Edit'}
  </button>`;
}

function renderDeliveryStatus(host: RoadmapPanelHost, item: RoadmapItem) {
  return html`<section class="path-panel" data-testid="roadmap-delivery-status">
    <h3>Delivery</h3>
    ${renderDeliveryBadge(host, item.id, 'roadmap-delivery-badge')}
  </section>`;
}

function renderDeliveryLineage(host: RoadmapPanelHost, item: RoadmapItem) {
  const projection = host._deliveryDetail?.roadmapItemId === item.id ? host._deliveryDetail : null;
  if (!projection) {
    // A blank panel reads as "nothing shipped". Say which one it is.
    return host._deliveryDetailLoading
      ? html`<div class="path-panel">
          <p class="muted" data-testid="delivery-lineage-loading">Loading delivery lineage…</p>
        </div>`
      : nothing;
  }
  const links = roadmapDeliveryBacklinks(projection);
  return html`<div class="path-panel">
    <div class="editor-head">
      <div>
        <h3>Delivery lineage</h3>
        <p class="muted">
          Backlog items, run families, and PRs the gateway derived for this roadmap item. Delivery
          is separate from the planning stage.
        </p>
      </div>
    </div>
    ${links.length
      ? html`<div class="delivery-links">
          ${links.map((link) =>
            // Evidence without a reachable destination — an archived-only run
            // family, a PR with no URL, a deleted backlog item — is still evidence.
            // Hiding it erased exactly the historical lineage this panel exists to
            // surface, so it renders as a non-navigable chip instead.
            link.href
              ? html`<a
                  class="delivery-link"
                  data-testid=${link.testId}
                  href=${link.href}
                  title=${link.detail}
                  target=${link.external ? '_blank' : '_self'}
                  rel=${link.external ? 'noopener noreferrer' : ''}
                  ><span class="delivery-link-kind">${link.kind}</span>${link.label}</a
                >`
              : html`<span
                  class="delivery-link delivery-link-inert"
                  data-testid=${link.testId}
                  title=${link.detail}
                  ><span class="delivery-link-kind">${link.kind}</span>${link.label}</span
                >`,
          )}
        </div>`
      : html`<p class="muted">No backlog, run, or PR evidence linked to this item yet.</p>`}
    ${projection.findings.length
      ? html`<ul class="delivery-findings">
          ${projection.findings.map(
            (finding) =>
              html`<li data-testid="roadmap-delivery-finding" data-finding-code=${finding.code}>
                <code>${finding.code}</code> — ${finding.detail} ${finding.remediation}
              </li>`,
          )}
        </ul>`
      : nothing}
  </div>`;
}

function renderViewEditor(host: RoadmapPanelHost, item: RoadmapItem) {
  return html`<div class="editor">
      <div class="editor-head">
        <div>
          <h2>${item.title}</h2>
          <p class="muted">${item.id} · ${item.filePath} · hash ${item.fileHash.slice(0, 8)}</p>
        </div>
        <div class="actions">
          ${renderEditorModeButtons(host)}
          <button
            class="secondary"
            data-testid="roadmap-prepare-prompt"
            ?disabled=${!host._listQuery.ready}
            title="Generate the refinement prompt file and mark this roadmap item as refining. This does not launch a runner."
            @click=${() => void refineSelectedRoadmapItem(host, false)}
          >
            Prepare prompt
          </button>
          <button
            data-testid="roadmap-refine-runner"
            ?disabled=${!host._listQuery.ready}
            title="Choose a runner/model, then launch or reopen the refinement session (Farmslot Chat or CLI Terminal) for this roadmap item."
            @click=${() => openRunnerPicker(host)}
          >
            Refine with runner
          </button>
          ${item.stage === 'refined'
            ? html`<button
                data-testid="roadmap-review-drafts"
                title="Review the generated backlog draft attachments before promoting them into backlog items."
                @click=${() => setPromotionOpen(host, true)}
              >
                Review drafts
              </button>`
            : nothing}
        </div>
      </div>
      ${renderDeliveryStatus(host, item)}
      <div class="badges">
        ${renderPlanningBadge(
          item.stage,
          item.stage === 'refined' || item.stage === 'promoted' ? 'positive' : 'default',
        )}
        ${renderPlanningBadge(item.project)}
        ${(item.targetProjects ?? []).map((project) => renderPlanningBadge(project, 'positive'))}
        ${renderTagChips(item.tags)}
        ${item.promotion?.length
          ? renderPlanningBadge(
              `${item.promotion.length} backlog link${item.promotion.length === 1 ? '' : 's'}`,
              'positive',
            )
          : nothing}
        ${host._promotionDraftAttachments.length
          ? renderPlanningBadge(
              `${host._promotionDraftAttachments.length} draft attachment${host._promotionDraftAttachments.length === 1 ? '' : 's'}`,
              'positive',
            )
          : nothing}
      </div>
      ${renderDeliveryLineage(host, item)} ${renderRefinementPromptPath(host, item)}
      ${renderDraftAttachmentSummary(host, item)}
      <pre class="body-view">${item.body || 'No roadmap body.'}</pre>
    </div>
    ${host._promotionOpen ? renderPromotionEditor(host, item) : nothing}
    ${renderGraphComposer(host, item)}`;
}

function renderEditHeaderActions(host: RoadmapPanelHost, item: RoadmapItem) {
  return html`<div class="actions">
    ${renderEditorModeButtons(host)}
    ${item.stage === 'archived'
      ? html`<button
          class="secondary"
          data-testid="roadmap-restore"
          ?disabled=${!host._listQuery.ready}
          @click=${() => void setSelectedStage(host, item.promotion?.length ? 'promoted' : 'rough')}
        >
          Restore
        </button>`
      : html`<button
          class="secondary"
          data-testid="roadmap-archive"
          ?disabled=${!host._listQuery.ready}
          @click=${() => void setSelectedStage(host, 'archived')}
        >
          Archive
        </button>`}
    ${item.stage !== 'promoted' && !item.promotion?.length
      ? html`<button
          class="danger"
          data-testid="roadmap-delete"
          ?disabled=${!host._listQuery.ready}
          @click=${() => void deleteSelectedRoadmapItem(host)}
        >
          Delete
        </button>`
      : nothing}
    <button
      class="secondary"
      data-testid="roadmap-prepare-prompt"
      ?disabled=${!host._listQuery.ready}
      title="Generate the refinement prompt file and mark this roadmap item as refining. This does not launch a runner."
      @click=${() => void refineSelectedRoadmapItem(host, false)}
    >
      Prepare prompt
    </button>
    <button
      data-testid="roadmap-refine-runner"
      ?disabled=${!host._listQuery.ready}
      title="Choose a runner/model, then launch or reopen the refinement session (Farmslot Chat or CLI Terminal) for this roadmap item."
      @click=${() => openRunnerPicker(host)}
    >
      Refine with runner
    </button>
    <button
      data-testid="roadmap-save"
      ?disabled=${!host._listQuery.ready || host._busy === 'save'}
      @click=${() => void saveSelectedRoadmapItem(host)}
    >
      Save
    </button>
  </div>`;
}

function renderEditFields(host: RoadmapPanelHost) {
  return html`<div class="grid">
    <div class="full">
      ${renderProjectPicker(
        host,
        'Owner project',
        'roadmap-edit-project',
        host._editProject,
        (project) => {
          host._editProject = project;
        },
      )}
    </div>
    <div class="full">
      ${renderTargetProjectPicker(
        host,
        'Target projects',
        'roadmap-edit-target-projects',
        host._editTargetProjects,
        (projects) => {
          host._editTargetProjects = projects;
        },
      )}
    </div>
    <div class="field full">
      Stage
      ${renderChoiceButtons({
        options: ROADMAP_ITEM_STAGES,
        value: host._editStage,
        onSelect: (stage) => {
          host._editStage = stage;
        },
        testId: 'roadmap-edit-stage',
      })}
    </div>
    <label class="full"
      >Title
      <input
        data-testid="roadmap-edit-title"
        .value=${host._editTitle}
        @input=${(e: Event) => (host._editTitle = (e.target as HTMLInputElement).value)}
      />
    </label>
    <label
      >Tags
      <input
        data-testid="roadmap-edit-tags"
        .value=${host._editTags}
        @input=${(e: Event) => (host._editTags = (e.target as HTMLInputElement).value)}
      />
    </label>
  </div>`;
}

function renderEditEditor(host: RoadmapPanelHost, item: RoadmapItem) {
  return html`<div class="editor">
      <div class="editor-head">
        <div>
          <h2>Edit roadmap item</h2>
          <p class="muted">${item.id} · ${item.filePath} · hash ${item.fileHash.slice(0, 8)}</p>
        </div>
        ${renderEditHeaderActions(host, item)}
      </div>
      ${renderDeliveryStatus(host, item)} ${renderEditFields(host)}
      ${renderRefinementPromptPath(host, item)}
      <label style="margin-top: 10px;"
        >Markdown body
        <voice-field .subject=${item.id}>
          <textarea
            data-testid="roadmap-edit-body"
            class="body"
            .value=${host._editBody}
            @input=${(e: Event) => (host._editBody = (e.target as HTMLTextAreaElement).value)}
          ></textarea>
        </voice-field>
      </label>
    </div>
    ${host._promotionOpen || item.stage === 'refined' ? renderPromotionEditor(host, item) : nothing}
    ${renderGraphComposer(host, item)}`;
}

export function renderRoadmapEditor(host: RoadmapPanelHost) {
  const item = getSelectedRoadmapItem(host);
  if (!item) return html`<div class="card empty">Select or create a roadmap item.</div>`;
  return host._editorMode === 'view' ? renderViewEditor(host, item) : renderEditEditor(host, item);
}
