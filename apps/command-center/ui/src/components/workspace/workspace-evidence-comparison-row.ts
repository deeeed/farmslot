// One criterion in Compare by AC: a Before/After pair, a single proof card or one line.
import { html, nothing, type TemplateResult } from 'lit';

import {
  evidenceClaimHeading,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewComparisonViewRow,
  type EvidenceReviewJudgmentRow,
  type EvidenceReviewModel,
  type EvidenceRowLayout,
  evidenceRowLayout,
} from '@farmslot/adapter-sdk/evidence';
import type { SelfPrincipalSummary } from '@farmslot/protocol';
import { acceptanceClaimLabel, acceptanceClaimRows } from '@farmslot/review-dispatch';

import { colors, radii } from '../../styles/theme-tokens.js';
import { isPlainClick } from '../progress-tracker/acceptance-panel.js';
import { gatewayMediaSrc } from '../shared/gateway-media-src.js';
import { renderCaptionLines } from '../shared/screenshot-caption.js';

import { renderVisualClaimJudgment } from './visual-claim-judgment.js';
import { renderInlineEvidenceClip } from './workspace-evidence-inline-clip.js';

export interface WorkspaceEvidenceComparison {
  model: EvidenceReviewModel;
  reviewer?: SelfPrincipalSummary | null;
  reviewing?: boolean;
  feedback?: import('@farmslot/review-dispatch').VisualJudgmentFeedback;
  /** The run the reasons are written for. */
  reviewScope?: string;
  reviewReason?(claimId: string): string;
  changeReviewReason?(claimId: string, reason: string): void;
  recordReview?(claimId: string, verdict: 'confirmed' | 'rejected'): void | Promise<void>;
  artifactUrl(path: string): string;
  openMedia(media: EvidenceReviewComparisonMedia, clipIndex?: number): void;
  openMoment(claimId: string, index: number): void;
  /** A criterion's proof file, opened in the host's evidence review instead of a new tab. */
  openProofFile?(claimId: string, artifactPath: string): void;
  changed(): void;
}

const SIDES = { before: 'Before', after: 'After' } as const;
const CARD_STYLE = `border:1px solid ${colors.bgCardHover};border-radius:${radii.md};background:${colors.bgCard};`;
const GRID_STYLE =
  'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:12px;margin-top:8px;';

export function setComparisonZoom(
  input: WorkspaceEvidenceComparison,
  scale: number,
  x = input.model.comparisonTransform.x,
  y = input.model.comparisonTransform.y,
): void {
  input.model.setComparisonTransform({ scale, x, y });
  input.changed();
}

/** One capture with the shared zoom, its source and its moments. */
export function renderComparisonMedia(
  input: WorkspaceEvidenceComparison,
  media: EvidenceReviewComparisonMedia,
  origin = 'Unassigned',
): TemplateResult {
  const transform = input.model.comparisonTransform;
  return html`<div class="ws-ac-media" style="min-width:0;">
    <button
      type="button"
      @click=${() => input.openMedia(media)}
      style="width:100%;height:230px;background:${colors.bgBase};border:1px solid ${colors.bgCardHover};overflow:hidden;cursor:zoom-in;"
      aria-label=${`Open ${media.name}`}
      @wheel=${(event: WheelEvent) => {
        event.preventDefault();
        setComparisonZoom(input, transform.scale + (event.deltaY < 0 ? 0.25 : -0.25));
      }}
      @pointermove=${(event: PointerEvent) => {
        if (event.buttons !== 1) return;
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        setComparisonZoom(
          input,
          transform.scale,
          (event.clientX - rect.left) / rect.width,
          (event.clientY - rect.top) / rect.height,
        );
      }}
    >
      ${media.mediaType === 'image'
        ? html`<img
            src=${gatewayMediaSrc(input.artifactUrl(media.artifactPath))}
            alt=${media.name}
            loading="lazy"
            style=${`width:100%;height:100%;object-fit:contain;transform:scale(${transform.scale});transform-origin:${transform.x * 100}% ${transform.y * 100}%;`}
          />`
        : html`<span>Open video fullscreen</span>`}
    </button>
    ${media.mediaType === 'image'
      ? renderCaptionLines(input.model.screenshotCaption(media.artifactPath))
      : nothing}
    <div style="color:${colors.textMuted};font-size:11px;overflow-wrap:anywhere;">
      ${media.capture?.role ?? origin} ·
      ${media.capture?.sourceCommit?.slice(0, 8) ?? 'source unknown'} · ${media.originalPath}
    </div>
    ${media.limitation
      ? html`<div style="color:${colors.textSecondary};font-size:11px;">${media.limitation}</div>`
      : nothing}
    ${media.clips.map(
      (clip, index) =>
        html`<button
          type="button"
          @click=${() => input.openMedia(media, index)}
          aria-label=${`Video moment for ${media.name}`}
        >
          Video ${formatMoment(clip.momentMs ?? clip.startMs)}
        </button>`,
    )}
  </div>`;
}

function renderChooser(
  input: WorkspaceEvidenceComparison,
  row: EvidenceReviewComparisonViewRow,
  role: keyof typeof SIDES,
  selected: EvidenceReviewComparisonMedia | undefined,
) {
  if (row[role].length <= 1) return nothing;
  return html`<select
    aria-label=${`Select ${role} for ${row.claim.id}`}
    @change=${(event: Event) => {
      input.model.chooseComparisonMedia(
        row.claim.id,
        role,
        (event.currentTarget as HTMLSelectElement).value,
      );
      input.changed();
    }}
    .value=${selected?.identity ?? ''}
  >
    <option value="">Choose a capture</option>
    ${row[role].map(
      (media) =>
        html`<option value=${media.identity} ?disabled=${!media.eligible}>
          ${media.name}${media.limitation ? ` (${media.limitation})` : ''}
        </option>`,
    )}
  </select>`;
}

function renderSide(
  input: WorkspaceEvidenceComparison,
  row: EvidenceReviewComparisonViewRow,
  role: keyof typeof SIDES,
) {
  const selected = role === 'before' ? row.selectedBefore : row.selectedAfter;
  return html`<div style="min-width:0;" data-comparison-side=${role}>
    <strong>${SIDES[role]}</strong> ${renderChooser(input, row, role, selected)}
    ${selected
      ? renderComparisonMedia(input, selected)
      : html`<div style="color:${colors.textMuted};font-size:12px;">
          Choose a capture to compare
        </div>`}
  </div>`;
}

function renderMore(
  input: WorkspaceEvidenceComparison,
  summary: string,
  media: readonly EvidenceReviewComparisonMedia[],
  origin?: string,
) {
  if (media.length === 0) return nothing;
  return html`<details style="margin-top:8px;">
    <summary>${summary} (${media.length})</summary>
    <div style=${GRID_STYLE}>
      ${media.map((entry) => renderComparisonMedia(input, entry, origin))}
    </div>
  </details>`;
}

function renderProofFile(
  input: WorkspaceEvidenceComparison,
  claimId: string,
  file: EvidenceReviewComparisonViewRow['primaryFiles'][number],
): TemplateResult {
  return html`<div>
    <a
      data-selected-proof-file
      href=${gatewayMediaSrc(input.artifactUrl(file.artifactPath))}
      target="_blank"
      rel="noopener"
      @click=${(event: MouseEvent) => {
        if (!input.openProofFile || !isPlainClick(event)) return;
        event.preventDefault();
        input.openProofFile(claimId, file.artifactPath);
      }}
    >
      Selected file · ${file.name}
    </a>
  </div>`;
}

function renderVisuals(
  input: WorkspaceEvidenceComparison,
  row: EvidenceReviewComparisonViewRow,
  layout: EvidenceRowLayout,
): TemplateResult {
  const { model } = input;
  const { clip, lead, sides } = layout;
  return html`${clip || lead || sides.length
    ? html`<div style=${GRID_STYLE}>
        ${sides.map((role) => renderSide(input, row, role))}
        ${clip
          ? renderInlineEvidenceClip({
              claimId: row.claim.id,
              clip,
              url: input.artifactUrl(model.artifactPath(clip.videoPath)),
              clips: row.claim.clips,
              openMoment: (index) => input.openMoment(row.claim.id, index),
            })
          : nothing}
        ${lead ? renderComparisonMedia(input, lead, 'Proof') : nothing}
      </div>`
    : nothing}
  ${model.comparisonFilter === 'all' && sides.length === 1 && sides[0] === 'before'
    ? html`<div style="color:${colors.textMuted};font-size:12px;">No qualified After capture</div>`
    : nothing}
  ${renderMore(input, 'More captures', layout.more, 'Proof')}
  ${renderMore(input, 'Recorded media unavailable for comparison', layout.unavailable)}
  ${renderMore(input, 'Review media', row.review)}
  ${row.primaryClip && !clip
    ? html`<button
        type="button"
        data-video-claim=${row.claim.id}
        style="margin-top:8px;"
        @click=${() => input.openMoment(row.claim.id, 0)}
      >
        Video ${formatMoment(row.primaryClip.momentMs ?? row.primaryClip.startMs)} ·
        ${row.primaryClip.caption}
      </button>`
    : nothing}`;
}

export function renderComparisonRow(
  input: WorkspaceEvidenceComparison,
  row: EvidenceReviewComparisonViewRow,
  judgment: EvidenceReviewJudgmentRow | undefined,
): TemplateResult {
  const layout = evidenceRowLayout(row);
  const heading = evidenceClaimHeading(row.claim);
  const verdict = html`<span data-ac-verdict style="color:${colors.textSecondary};"
    >${[
      acceptanceClaimLabel(
        acceptanceClaimRows({ claims: [row.claim], recording: input.model.recording })[0],
      ),
      ...(row.claim.reviewLabels ?? []),
    ].join(' · ')}</span
  >`;
  const source = row.sourceUrl
    ? html`<a href=${row.sourceUrl} target="_blank" rel="noopener">Original Jira AC</a>`
    : nothing;
  const controls = judgment
    ? renderVisualClaimJudgment({
        row: judgment,
        busy: input.reviewing || !input.recordReview,
        feedback: input.feedback,
        reviewScope: input.reviewScope,
        reason: input.reviewReason?.(row.claim.id) ?? '',
        changeReason: (reason) => input.changeReviewReason?.(row.claim.id, reason),
        record: (verdict) => {
          void input.recordReview?.(row.claim.id, verdict);
        },
      })
    : nothing;
  if (layout.kind === 'compact')
    return html`<article
      class="ws-ac-compact"
      data-ac=${row.claim.id}
      data-ac-layout="compact"
      style=${CARD_STYLE}
    >
      <details>
        <summary title=${heading}><strong>${heading}</strong></summary>
      </details>
      ${verdict} ${source} ${controls}
    </article>`;
  return html`<article
    data-ac=${row.claim.id}
    data-ac-layout=${layout.kind}
    style=${`${CARD_STYLE}padding:12px;`}
  >
    <div style="display:flex;justify-content:space-between;gap:12px;">
      <strong>${heading}</strong> ${source}
    </div>
    <div style="margin:8px 0;">${verdict}</div>
    ${row.primaryFiles.map((file) => renderProofFile(input, row.claim.id, file))}
    ${renderVisuals(input, row, layout)} ${controls}
  </article>`;
}

function formatMoment(ms: number): string {
  return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(Math.floor(ms % 1000)).padStart(3, '0')}`;
}
