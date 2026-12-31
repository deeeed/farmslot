import { html, nothing } from 'lit';

import type { RoadmapItem, RoadmapRefinementSessionGetResult } from '@farmslot/protocol';
import {
  DEFAULT_ROADMAP_REFINEMENT_MODEL,
  DEFAULT_ROADMAP_REFINEMENT_RUNNER,
} from '@farmslot/protocol';

import '../../shared/voice-field.js';

import { renderMarkdown } from '../../../utils/markdown.js';
import { gatewayMediaHtml } from '../../shared/gateway-media-src.js';
import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import {
  existingRefinementSessionCopy,
  renderRefinementTransportField,
} from '../../shared/refinement-session.js';
import type { PromotionDraft } from '../roadmap-panel-model.js';

import {
  promotionAttachmentsForItem,
  promotionDraftAttachmentChanged,
  promotionDraftMarkdown,
  savePromotionDraftAttachment,
} from './artifacts-controller.js';
import {
  continueExistingRefinementSession,
  refineSelectedRoadmapItem,
  removePromotionSpec,
  setPromotionDraftModalMode,
  updatePromotionSpec,
} from './mutations-controller.js';
import { setRunnerPickerOpen } from './selection-controller.js';
import { getSelectedRoadmapItem, getTargetProjectOptions } from './selection-model.js';
import {
  DEFAULT_REFINEMENT_CHOICE,
  type PromotionDraftModalMode,
  type PromptViewerMode,
  type RoadmapPanelHost,
  SAFETY_TIERS,
} from './types.js';
import { closePromotionDraftModal } from './url-state.js';

function renderArtifactModal(args: {
  ariaLabel: string;
  title: string;
  subtitle?: string;
  toolbar: unknown;
  content: unknown;
  onClose: () => void;
}) {
  return html`<div class="modal-backdrop" @click=${args.onClose}>
    <section
      class="runner-modal artifact-modal"
      role="dialog"
      aria-modal="true"
      aria-label=${args.ariaLabel}
      @click=${(event: Event) => event.stopPropagation()}
    >
      <header>
        <div class="artifact-header">
          <h3>${args.title}</h3>
          ${args.subtitle ? html`<p class="muted">${args.subtitle}</p>` : nothing}
        </div>
        <div class="artifact-toolbar">
          ${args.toolbar}
          <button class="secondary" type="button" @click=${args.onClose}>Close</button>
        </div>
      </header>
      ${args.content}
    </section>
  </div>`;
}

export function renderPromptViewer(host: RoadmapPanelHost) {
  if (!host._promptViewerPath) return nothing;
  const preview = host._promptPreviews[host._promptViewerPath];
  const promptPath = preview?.absolutePath ?? host._promptViewerPath;
  const promptFile = promptPath.split('/').filter(Boolean).at(-1) ?? promptPath;
  return renderArtifactModal({
    ariaLabel: 'Generated refinement prompt',
    title: promptFile,
    subtitle: promptPath,
    onClose: () => {
      host._promptViewerPath = '';
    },
    toolbar: html`<div class="field artifact-mode">
      View
      ${renderChoiceButtons({
        options: ['raw', 'markdown'] satisfies PromptViewerMode[],
        value: host._promptViewerMode,
        labels: { raw: 'Raw', markdown: 'Markdown' },
        onSelect: (mode) => {
          host._promptViewerMode = mode;
        },
        testId: 'roadmap-prompt-view-mode',
      })}
    </div>`,
    content: preview
      ? host._promptViewerMode === 'markdown'
        ? html`<div class="prompt-markdown">
            ${gatewayMediaHtml(renderMarkdown(preview.content))}
          </div>`
        : html`<pre class="prompt-preview">${preview.content}</pre>`
      : html`<div class="muted">
          ${host._promptPreviewLoading === host._promptViewerPath
            ? 'Loading prompt...'
            : 'Prompt unavailable.'}
        </div>`,
  });
}

export function renderPromotionAttachmentViewer(host: RoadmapPanelHost) {
  const attachment = host._promotionAttachmentViewer;
  if (!attachment) return nothing;
  return renderArtifactModal({
    ariaLabel: 'Review backlog draft attachment',
    title: attachment.filename,
    subtitle: attachment.virtualPath,
    onClose: () => {
      host._promotionAttachmentViewer = null;
    },
    toolbar: html`<div class="field artifact-mode">
      View
      ${renderChoiceButtons({
        options: ['raw', 'markdown'] satisfies PromptViewerMode[],
        value: host._promptViewerMode,
        labels: { raw: 'Raw', markdown: 'Markdown' },
        onSelect: (mode) => {
          host._promptViewerMode = mode;
        },
        testId: 'roadmap-promotion-attachment-view-mode',
      })}
    </div>`,
    content:
      host._promptViewerMode === 'markdown'
        ? html`<div class="prompt-markdown">
            ${gatewayMediaHtml(renderMarkdown(attachment.content))}
          </div>`
        : html`<pre class="prompt-preview">${attachment.content}</pre>`,
  });
}

function renderPromotionDraftModalToolbar(
  host: RoadmapPanelHost,
  item: RoadmapItem,
  spec: PromotionDraft,
  index: number,
) {
  const persistedAttachment = host._promotionDraftAttachments[index];
  const attachmentChanged = promotionDraftAttachmentChanged(host, item, spec, index);
  return html`<div class="field artifact-mode">
      Mode
      ${renderChoiceButtons({
        options: ['view', 'edit'] satisfies PromotionDraftModalMode[],
        value: host._promotionDraftModalMode,
        labels: { view: 'View', edit: 'Edit' },
        onSelect: (mode) => setPromotionDraftModalMode(host, mode),
        testId: 'roadmap-promotion-draft-mode',
      })}
    </div>
    <button
      type="button"
      data-testid=${`roadmap-promote-save-${index}`}
      ?disabled=${!host._listQuery.ready ||
      !persistedAttachment ||
      !attachmentChanged ||
      host._busy === `promotion-draft-save-${index}`}
      title=${persistedAttachment
        ? 'Save this draft back to its attached markdown file.'
        : 'This draft is not backed by an attached file yet.'}
      @click=${() => void savePromotionDraftAttachment(host, item, index)}
    >
      Save
    </button>
    <button
      class="danger"
      type="button"
      ?disabled=${!host._listQuery.ready || host._promotionDrafts.length <= 1}
      @click=${() => removePromotionSpec(host, index)}
    >
      Remove
    </button>`;
}

function renderPromotionDraftModalContent(
  host: RoadmapPanelHost,
  spec: PromotionDraft,
  index: number,
) {
  if (host._promotionDraftModalMode === 'view') {
    return html`<div class="prompt-markdown">
      ${gatewayMediaHtml(renderMarkdown(promotionDraftMarkdown(spec, index)))}
    </div>`;
  }
  return html`<div class="draft-editor">
    <div class="field">
      Target project
      ${renderChoiceButtons({
        options: getTargetProjectOptions(host),
        value: spec.project,
        onSelect: (project) => updatePromotionSpec(host, index, { project }),
        testId: `roadmap-promote-project-${index}`,
      })}
    </div>
    <label
      >Backlog title
      <input
        data-testid=${`roadmap-promote-title-${index}`}
        .value=${spec.title}
        @input=${(e: Event) =>
          updatePromotionSpec(host, index, { title: (e.target as HTMLInputElement).value })}
      />
    </label>
    <label
      >Backlog markdown
      <voice-field .subject=${`${host._selectedId}:${index}`}>
        <textarea
          data-testid=${`roadmap-promote-body-${index}`}
          class="body"
          .value=${spec.body}
          @input=${(e: Event) =>
            updatePromotionSpec(host, index, { body: (e.target as HTMLTextAreaElement).value })}
        ></textarea>
      </voice-field>
    </label>
  </div>`;
}

export function renderPromotionDraftModal(host: RoadmapPanelHost, item: RoadmapItem) {
  const index = host._promotionDraftModalIndex;
  const spec = host._promotionDrafts[index];
  if (index < 0 || !spec) return nothing;
  const attachment = promotionAttachmentsForItem(host, item)[index];
  return renderArtifactModal({
    ariaLabel: 'Review backlog draft',
    title: spec.title || `Draft ${index + 1}`,
    subtitle: attachment?.virtualPath ?? `Draft ${index + 1}`,
    onClose: () => closePromotionDraftModal(host),
    toolbar: renderPromotionDraftModalToolbar(host, item, spec, index),
    content: renderPromotionDraftModalContent(host, spec, index),
  });
}

function renderExistingSessionCard(
  host: RoadmapPanelHost,
  existingSession: RoadmapRefinementSessionGetResult | null,
  loadingSession: boolean,
) {
  if (existingSession) {
    const copy = existingRefinementSessionCopy(existingSession, 'roadmap item');
    return html`<section class="session-card" data-testid="roadmap-existing-refinement-session">
      <header>
        <div>
          <h3>Existing refinement session</h3>
          <p class="muted">${copy.detail}</p>
        </div>
        <button
          data-testid="roadmap-refine-continue-existing"
          type="button"
          ?disabled=${!host._listQuery.ready || host._busy === 'refine-launch'}
          @click=${() => void continueExistingRefinementSession(host)}
        >
          Continue
        </button>
      </header>
      <code>${copy.code}</code>
    </section>`;
  }
  return loadingSession
    ? html`<p class="muted">Checking for an existing refinement session...</p>`
    : nothing;
}

export function renderRunnerPicker(host: RoadmapPanelHost) {
  const selected = getSelectedRoadmapItem(host);
  if (!host._runnerPickerOpen || !selected) return nothing;
  const loadingSession = host._refinementSessionLoading === selected.id;
  const existingSession = host._existingRefinementSession?.exists
    ? host._existingRefinementSession
    : null;
  return html`<div class="modal-backdrop" @click=${() => setRunnerPickerOpen(host, false)}>
    <section
      class="runner-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Refine with runner"
      @click=${(event: Event) => event.stopPropagation()}
    >
      <header>
        <div>
          <h2>Refine with runner</h2>
          <p class="muted">Launch a refinement session for ${selected.title}.</p>
          <p class="muted">
            Default: ${DEFAULT_ROADMAP_REFINEMENT_RUNNER} / ${DEFAULT_ROADMAP_REFINEMENT_MODEL}
          </p>
        </div>
        <button class="secondary" type="button" @click=${() => setRunnerPickerOpen(host, false)}>
          Close
        </button>
      </header>
      ${renderExistingSessionCard(host, existingSession, loadingSession)}
      <div class="grid">
        ${existingSession
          ? nothing
          : renderRefinementTransportField(host, 'roadmap-refine-transport')}
        <div class="full">
          <review-dispatch-picker
            .viewModel=${host._refinementPicker}
            @review-dispatch-change=${() => host.requestUpdate()}
          ></review-dispatch-picker>
        </div>
        <div class="field full">
          Permission mode
          ${renderChoiceButtons({
            options: [DEFAULT_REFINEMENT_CHOICE, ...SAFETY_TIERS],
            value: host._refineSafetyTier || DEFAULT_REFINEMENT_CHOICE,
            labels: {
              [DEFAULT_REFINEMENT_CHOICE]: 'Default',
              sandboxed: 'Sandboxed',
              'full-auto': 'Full auto',
              dangerous: 'Dangerous',
            },
            onSelect: (tier) => {
              host._refineSafetyTier = tier === DEFAULT_REFINEMENT_CHOICE ? '' : tier;
            },
            testId: 'roadmap-refine-safety-tier',
          })}
        </div>
        <label class="full"
          >Command template override
          <input
            data-testid="roadmap-refine-command"
            placeholder="project default; supports {{runner}}, {{model}}, {{prompt_path}}, {{item_file}}, {{safety_tier}}, {{safety_flags}}"
            .value=${host._refineCommand}
            @input=${(event: Event) =>
              (host._refineCommand = (event.target as HTMLInputElement).value)}
          />
        </label>
      </div>
      <footer>
        <p class="muted">
          Escape closes this dialog.
          ${existingSession
            ? 'This action continues the existing session.'
            : 'Launch creates or reopens the refinement session.'}
        </p>
        <div class="actions">
          <button class="secondary" type="button" @click=${() => setRunnerPickerOpen(host, false)}>
            Cancel
          </button>
          <button
            data-testid="roadmap-refine-runner-launch"
            type="button"
            ?disabled=${!host._listQuery.ready || host._busy === 'refine-launch' || loadingSession}
            @click=${() =>
              existingSession
                ? void continueExistingRefinementSession(host)
                : void refineSelectedRoadmapItem(host, true)}
          >
            ${existingSession ? 'Continue existing session' : 'Launch runner'}
          </button>
        </div>
      </footer>
    </section>
  </div>`;
}
