// Compare by AC: the toolbar, one card per criterion and the retained media no criterion owns.
import { html, nothing, type TemplateResult } from 'lit';

import {
  evidenceFallbackMedia,
  type EvidenceReviewComparisonFilter,
  type EvidenceReviewModel,
  withoutAgentPreviews,
} from '@farmslot/adapter-sdk/evidence';

import { colors } from '../../styles/theme-tokens.js';
import { gatewayMediaSrc } from '../shared/gateway-media-src.js';
import { evidenceLabel, renderCaptionLines } from '../shared/screenshot-caption.js';

import {
  renderComparisonMedia,
  renderComparisonRow,
  setComparisonZoom,
  type WorkspaceEvidenceComparison,
} from './workspace-evidence-comparison-row.js';

export type { WorkspaceEvidenceComparison } from './workspace-evidence-comparison-row.js';

const FILTERS: readonly EvidenceReviewComparisonFilter[] = [
  'all',
  'before',
  'after',
  'review',
  'screenshots',
  'moments',
  'unassigned',
];
/** Thumbnails shown before the rest is left to the Unassigned filter. */
const FALLBACK_THUMBNAILS = 8;

function comparisonStyles(): TemplateResult {
  return html`<style>
    .ws-compare-by-ac button,
    .ws-compare-by-ac select,
    .ws-compare-by-ac textarea {
      border: 1px solid ${colors.bgCardHover};
      background: ${colors.bgSurface};
      color: ${colors.textSecondary};
      border-radius: 4px;
      padding: 5px 8px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    .ws-compare-by-ac button[aria-pressed='true'] {
      color: ${colors.accent};
      border-color: ${colors.accent};
      background: ${colors.accent}18;
    }
    .ws-compare-by-ac a {
      color: ${colors.accent};
      font-size: 12px;
      white-space: nowrap;
    }
    .ws-ac-compact {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 12px;
      padding: 6px 12px;
      font-size: 12px;
    }
    .ws-ac-compact > details {
      flex: 1 1 260px;
      min-width: 0;
    }
    /* One line until opened: a long criterion has nowhere else to be read in full. */
    .ws-ac-compact summary {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      list-style: none;
      border-radius: 4px;
      cursor: pointer;
    }
    .ws-ac-compact [open] > summary {
      white-space: normal;
    }
    .ws-ac-compact summary:hover {
      background: ${colors.bgCardHover};
    }
    .ws-ac-compact summary:focus-visible {
      outline: 2px solid ${colors.accent};
    }
  </style>`;
}

function renderGateSnapshot(snapshot: EvidenceReviewModel['gateSnapshot']) {
  return snapshot
    ? html`<div
        style="padding:10px;border:1px solid ${colors.bgCardHover};border-radius:6px;background:${colors.bgCard};font-size:12px;"
      >
        <div>Review head <code>${snapshot.headSha ?? 'not captured'}</code></div>
        <div>${snapshot.reviewRequirement.label}</div>
        <div>Own review: ${snapshot.ownReviewVerdict ?? 'not captured'}</div>
        ${snapshot.reviews.map(
          (review) =>
            html`<div>
              Review history: ${review.mode} · ${review.verdict}${review.stale ? ' · stale' : ''} ·
              head
              <code
                >${review.reviewedHeadSha ?? review.reviewSnapshot?.headSha ?? 'not captured'}</code
              >
            </div>`,
        )}
        <div>
          CI parity
          ${snapshot.ci.length
            ? snapshot.ci.map((check) => `${check.reference}: ${check.status}`).join('; ')
            : 'not captured for this head'}
        </div>
        ${snapshot.requirements.length
          ? html`<details>
              <summary>Open requirements (${snapshot.requirements.length})</summary>
              ${snapshot.requirements.map((reason) => html`<p>${reason.message}</p>`)}
            </details>`
          : nothing}
        <strong>Next action: ${snapshot.nextAction}</strong>
      </div>`
    : nothing;
}

function renderToolbar(input: WorkspaceEvidenceComparison): TemplateResult {
  const { model } = input;
  const transform = model.comparisonTransform;
  return html`<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
    <strong>Compare by AC</strong>
    ${FILTERS.map(
      (filter) =>
        html`<button
          type="button"
          data-comparison-filter=${filter}
          aria-pressed=${model.comparisonFilter === filter}
          @click=${() => {
            model.setComparisonFilter(filter);
            input.changed();
          }}
        >
          ${filter === 'moments'
            ? 'Video moments'
            : filter === 'unassigned'
              ? `Unassigned (${model.unassigned.length})`
              : filter[0]!.toUpperCase() + filter.slice(1)}
        </button>`,
    )}
    <button
      type="button"
      @click=${() => setComparisonZoom(input, transform.scale - 0.25)}
      aria-label="Zoom out"
    >
      −</button
    ><span>${Math.round(transform.scale * 100)}%</span>
    <button
      type="button"
      @click=${() => setComparisonZoom(input, transform.scale + 0.25)}
      aria-label="Zoom in"
    >
      +
    </button>
    <button
      type="button"
      @click=${() => {
        model.resetComparisonTransform();
        input.changed();
      }}
    >
      Reset zoom
    </button>
  </div>`;
}

/** Retained media no criterion owns, in view while no criterion has a capture of its own. */
function renderFallbackMedia(input: WorkspaceEvidenceComparison) {
  const { model } = input;
  const media = withoutAgentPreviews(evidenceFallbackMedia(model), (entry) => entry.artifactPath);
  if (media.length === 0) return nothing;
  const hidden = media.length - FALLBACK_THUMBNAILS;
  return html`<div
    data-testid="comparison-fallback-media"
    style="border:1px solid ${colors.bgCardHover};border-radius:6px;padding:10px 12px;background:${colors.bgCard};"
  >
    <div style="font-size:12px;color:${colors.textSecondary};margin-bottom:8px;">
      Captured media, not linked to a criterion
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      ${media
        .slice(0, FALLBACK_THUMBNAILS)
        .map(
          (entry) =>
            html`<div style="width:132px;align-self:flex-start;">
              <button
                type="button"
                data-fallback-media=${entry.artifactPath}
                aria-label=${`Open ${entry.mediaType === 'image' ? evidenceLabel(entry.artifactPath, model) : entry.name}`}
                title=${entry.name}
                style="width:132px;height:92px;padding:0;overflow:hidden;cursor:zoom-in;"
                @click=${() => input.openMedia(entry)}
              >
                ${entry.mediaType === 'image'
                  ? html`<img
                      src=${gatewayMediaSrc(input.artifactUrl(entry.artifactPath))}
                      alt=${entry.name}
                      loading="lazy"
                      style="width:100%;height:100%;object-fit:contain;display:block;"
                    />`
                  : html`<span>▶ ${entry.name}</span>`}</button
              >${entry.mediaType === 'image'
                ? renderCaptionLines(model.screenshotCaption(entry.artifactPath))
                : nothing}
            </div>`,
        )}
      ${hidden > 0
        ? html`<button
            type="button"
            data-fallback-more
            @click=${() => {
              model.setComparisonFilter('unassigned');
              input.changed();
            }}
          >
            +${hidden} more
          </button>`
        : nothing}
    </div>
  </div>`;
}

export function renderComparisonPreview(input: WorkspaceEvidenceComparison): TemplateResult {
  const { model } = input;
  const view = model.comparisonView;
  const rawArtifacts = model.rawArtifacts(model.artifactInventory);
  const judgments = new Map(
    model.judgmentRows(input.reviewer ?? null).map((entry) => [entry.claim.id, entry]),
  );
  return html`<section
    class="ws-compare-by-ac"
    data-testid="compare-by-ac"
    style="display:flex;flex-direction:column;gap:12px;"
  >
    ${comparisonStyles()} ${renderGateSnapshot(model.gateSnapshot)} ${renderToolbar(input)}
    ${model.packageStatus
      ? html`<div>
          ${model.packageStatus.status} · ${model.packageStatus.path} ·
          ${model.packageStatus.summary}
        </div>`
      : nothing}
    ${model.comparisonErrors.map(
      (issue) =>
        html`<p style="color:${colors.statusFail};">
          ${issue.code}: ${issue.artifactPath} · ${issue.message}. Refresh the gate package or
          select another capture.
        </p>`,
    )}
    ${view.rows.map((row) => renderComparisonRow(input, row, judgments.get(row.claim.id)))}
    ${renderFallbackMedia(input)}
    ${model.comparisonFilter === 'all' && rawArtifacts.length
      ? html`<details data-testid="comparison-raw-artifacts">
          <summary>raw artifacts (${rawArtifacts.length})</summary>
          ${rawArtifacts.map(
            (artifact) =>
              html`<div>
                <a
                  href=${gatewayMediaSrc(input.artifactUrl(artifact.path))}
                  target="_blank"
                  rel="noopener"
                >
                  ${artifact.path}
                </a>
              </div>`,
          )}
        </details>`
      : nothing}
    ${model.comparisonFilter !== 'all' && view.unassigned.length
      ? html`<details open=${model.comparisonFilter === 'unassigned' || nothing}>
          <summary>Unassigned (${view.unassigned.length})</summary>
          <p>These files have no recorded AC and role binding.</p>
          <div
            style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;"
          >
            ${view.unassigned.map((media) => renderComparisonMedia(input, media))}
          </div>
        </details>`
      : nothing}
  </section>`;
}
