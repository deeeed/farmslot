import { html, nothing } from 'lit';

import type { RoadmapItem } from '@farmslot/protocol';
import { ROADMAP_UNASSIGNED_PROJECT } from '@farmslot/protocol';

import { renderPlanningBadge } from '../../shared/planning-badges.js';
import { parsePromotionDraftsFromRoadmapBody } from '../roadmap-panel-model.js';

import {
  openPromotionAttachmentViewer,
  openPromptViewer,
  promotionAttachmentsForItem,
} from './artifacts-controller.js';
import {
  addPromotionSpec,
  openPromotionDraftModal,
  promoteSelectedRoadmapItem,
} from './mutations-controller.js';
import { setPromotionOpen } from './selection-controller.js';
import type { RoadmapPanelHost } from './types.js';

export function renderRefinementPromptPath(host: RoadmapPanelHost, item: RoadmapItem) {
  if (!item.refinementPromptPath) return nothing;
  const preview = host._promptPreviews[item.refinementPromptPath];
  const promptPath = preview?.absolutePath ?? item.refinementPromptPath;
  const promptFile = promptPath.split('/').filter(Boolean).at(-1) ?? promptPath;
  return html`<div class="path-panel">
    <div class="editor-head">
      <div>
        <h3>Runner prompt</h3>
      </div>
      <button
        class="artifact-link"
        type="button"
        title=${promptPath}
        @click=${() => openPromptViewer(host, item.refinementPromptPath!)}
      >
        ${promptFile}
      </button>
    </div>
  </div>`;
}

function renderPromotionAttachmentCards(host: RoadmapPanelHost, item: RoadmapItem) {
  const attachments = promotionAttachmentsForItem(host, item);
  return html`<div class="attachment-grid" data-testid="roadmap-promotion-attachments">
    ${host._promotionDraftAttachmentLoading === item.id
      ? html`<div class="muted">Loading draft attachments...</div>`
      : nothing}
    ${attachments.map(
      (attachment, index) =>
        html`<div class="attachment-card">
          <div>
            <h3>${attachment.filename}</h3>
            <p>${attachment.virtualPath}</p>
          </div>
          <div class="badges">
            ${renderPlanningBadge(
              host._promotionDrafts[index]?.project || ROADMAP_UNASSIGNED_PROJECT,
            )}
            ${renderPlanningBadge(host._promotionDrafts[index]?.title || 'Untitled draft')}
          </div>
          <button
            class="artifact-link"
            type="button"
            title=${attachment.virtualPath}
            @click=${() => openPromotionAttachmentViewer(host, attachment)}
          >
            Review
          </button>
        </div>`,
    )}
  </div>`;
}

export function renderDraftAttachmentSummary(host: RoadmapPanelHost, item: RoadmapItem) {
  if (
    item.stage !== 'refined' &&
    !host._promotionDraftAttachments.length &&
    host._promotionDraftAttachmentLoading !== item.id
  ) {
    return nothing;
  }
  return html`<div class="path-panel">
    <div class="editor-head">
      <div>
        <h3>Backlog draft attachments</h3>
        <p class="muted">Review these draft spec files before promoting them into backlog items.</p>
      </div>
      ${host._promotionDraftAttachments.length
        ? renderPlanningBadge(
            `${host._promotionDraftAttachments.length} attached draft${host._promotionDraftAttachments.length === 1 ? '' : 's'}`,
            'positive',
          )
        : nothing}
    </div>
    ${renderPromotionAttachmentCards(host, item)}
  </div>`;
}

function renderPromotionDraftCards(host: RoadmapPanelHost, item: RoadmapItem) {
  const attachments = promotionAttachmentsForItem(host, item);
  return html`<div class="draft-card-grid" data-testid="roadmap-promotion-draft-cards">
    ${host._promotionDrafts.map((spec, index) => {
      const attachment = attachments[index];
      return html`<article class="draft-card">
        <div>
          <h3>${spec.title || `Draft ${index + 1}`}</h3>
          <p class="muted">${attachment?.virtualPath ?? `Draft ${index + 1}`}</p>
        </div>
        <div class="badges">
          ${renderPlanningBadge(spec.project || ROADMAP_UNASSIGNED_PROJECT)}
          ${renderPlanningBadge(`Draft ${index + 1}`)}
        </div>
        <div class="actions">
          <button
            type="button"
            data-testid=${`roadmap-promote-view-${index}`}
            @click=${() => openPromotionDraftModal(host, index, 'view')}
          >
            View
          </button>
          <button
            class="secondary"
            type="button"
            data-testid=${`roadmap-promote-edit-${index}`}
            @click=${() => openPromotionDraftModal(host, index, 'edit')}
          >
            Edit
          </button>
        </div>
      </article>`;
    })}
  </div>`;
}

export function renderPromotionEditor(host: RoadmapPanelHost, item: RoadmapItem) {
  const parsedDraftCount = parsePromotionDraftsFromRoadmapBody(item.body).length;
  return html`<div class="card promotion-review">
    <div class="editor-head">
      <div>
        <h3>Review backlog drafts</h3>
        <p class="muted">
          Confirm these generated drafts, edit anything that is off, then promote them into real
          backlog items.
        </p>
        <div class="promotion-summary">
          ${renderPlanningBadge(
            `${host._promotionDrafts.length} draft${host._promotionDrafts.length === 1 ? '' : 's'}`,
            'positive',
          )}
          ${item.stage !== 'refined'
            ? renderPlanningBadge(`stage: ${item.stage}`, 'default')
            : nothing}
          ${parsedDraftCount ? renderPlanningBadge('from roadmap drafts', 'positive') : nothing}
          ${host._promotionDraftAttachments.length
            ? renderPlanningBadge('persisted attachments', 'positive')
            : nothing}
        </div>
      </div>
      <div class="actions">
        <button class="secondary" @click=${() => addPromotionSpec(host)}>Add draft</button>
        <button class="secondary" @click=${() => setPromotionOpen(host, false)}>Close</button>
      </div>
    </div>
    ${item.promotion?.length
      ? html`<div class="badges" style="margin-bottom: 10px;">
          ${item.promotion.map((entry) =>
            renderPlanningBadge(
              entry.specPath ?? entry.backlogItemId ?? 'backlog link',
              'positive',
            ),
          )}
        </div>`
      : nothing}
    ${renderPromotionDraftCards(host, item)}
    <div class="actions" style="margin-top: 10px;">
      <button
        data-testid="roadmap-promote"
        ?disabled=${!host._listQuery.ready || item.stage !== 'refined' || host._busy === 'promote'}
        @click=${() => void promoteSelectedRoadmapItem(host)}
      >
        Promote ${host._promotionDrafts.length}
        draft${host._promotionDrafts.length === 1 ? '' : 's'}
      </button>
    </div>
  </div>`;
}

export function renderGraphComposer(host: RoadmapPanelHost, item: RoadmapItem) {
  return item.promotion?.length
    ? html`<roadmap-graph-composer
        .item=${item}
        .backlogItems=${host._backlogItems}
        .workGraphs=${host._workGraphs}
        .tagsInput=${host._editTags}
        @roadmap-graph-message=${(event: CustomEvent<string>) => {
          host._message = event.detail;
          host._error = '';
        }}
        @roadmap-graph-error=${(event: CustomEvent<string>) => {
          host._error = event.detail;
          host._message = '';
        }}
      ></roadmap-graph-composer>`
    : nothing;
}
