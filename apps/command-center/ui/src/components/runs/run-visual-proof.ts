import { html, nothing } from 'lit';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type { FamilyObservabilityArtifact } from '@farmslot/protocol';
import {
  previewRunVisuals,
  type RunVisual,
  runVisualCountLabel,
  runVisualEmptyLabel,
  type RunVisualEvidence,
  type RunVisualPair,
} from '@farmslot/review-dispatch';

import { gatewayMediaSrc, gatewayVideoSrc } from '../shared/gateway-media-src.js';
import { captionFor, captionStatusText } from '../shared/screenshot-caption.js';

export type RunDetailVisual = RunVisual<FamilyObservabilityArtifact>;

/** Pairs and tiles above the fold; the viewer and the file lists hold the rest. */
const MAX_PAIRS = 2;
const MAX_TILES = 8;

export interface RunVisualProofContext {
  evidence: RunVisualEvidence<FamilyObservabilityArtifact>;
  /** The recipe attempts are still being read. */
  loading: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  url: (visual: RunDetailVisual) => string;
  open: (visual: RunDetailVisual) => void;
  /** The open evidence package, which knows a screenshot's step and intent. */
  model?: Pick<EvidenceReviewModel, 'screenshotCaption'> | null;
  /** Opens a pair in its criterion's review, on the side that was chosen. */
  openPair: (pair: RunVisualPair<FamilyObservabilityArtifact>, visual: RunDetailVisual) => void;
}

function renderTile(
  ctx: RunVisualProofContext,
  visual: RunDetailVisual,
  open: () => void,
  side = '',
) {
  const url = ctx.url(visual);
  const video = visual.kind === 'video';
  const caption = video ? null : captionFor(visual.key, ctx.model);
  const label = caption?.title ?? visual.label;
  return html`<button
    type="button"
    class="visual-tile"
    data-testid="run-visual"
    data-kind=${visual.kind}
    data-path=${visual.key}
    title=${visual.key}
    aria-label=${`${video ? 'Play video' : 'Open screenshot'} ${side ? `${side}: ` : ''}${label}`}
    @click=${open}
  >
    <span class="visual-media"
      >${video
        ? html`<video src=${gatewayVideoSrc(url)} muted playsinline preload="metadata"></video
            ><span class="visual-play" aria-hidden="true">▶</span>`
        : html`<img src=${gatewayMediaSrc(url)} alt="" loading="lazy" />`}</span
    >
    <span class="visual-label">${side ? html`<strong>${side}</strong> ` : nothing}${label}</span>
    ${caption ? html`<span class="visual-step">${captionStatusText(caption)}</span>` : nothing}
  </button>`;
}

/** The run's screenshots and videos, ahead of its cost, metadata, pipeline and documents. */
export function renderRunVisualProof(ctx: RunVisualProofContext): unknown {
  const { evidence } = ctx;
  if (!evidence.visuals.length)
    return html`<p class="visual-empty" role="status" data-testid="run-visual-empty">
      ${runVisualEmptyLabel({ missingCount: evidence.missingCount, loading: ctx.loading })}
    </p>`;
  const pairs = ctx.expanded ? evidence.pairs : evidence.pairs.slice(0, MAX_PAIRS);
  const paired = new Set(pairs.flatMap(({ before, after }) => [before.key, after.key]));
  const singles = evidence.visuals.filter(({ key }) => !paired.has(key));
  const shown = ctx.expanded ? singles : previewRunVisuals(singles, MAX_TILES);
  return html`<section
    class="visual-proof"
    data-testid="run-visual-proof"
    aria-label="Visual proof"
  >
    <div class="visual-head">
      <strong>Visual proof</strong>
      <span class="meta-label" data-testid="run-visual-count"
        >${runVisualCountLabel(evidence)}</span
      >
      ${ctx.expanded || shown.length < singles.length
        ? html`<button
            type="button"
            class="evidence-link"
            data-testid="run-visual-toggle"
            aria-expanded=${ctx.expanded}
            @click=${ctx.onToggleExpanded}
          >
            ${ctx.expanded ? 'Show fewer' : `Show all ${evidence.visuals.length}`}
          </button>`
        : nothing}
    </div>
    ${pairs.length
      ? html`<div class="visual-pairs">
          ${pairs.map(
            (pair) =>
              html`<div
                class="visual-pair"
                data-testid="run-visual-pair"
                data-claim=${pair.claimId}
              >
                ${renderTile(ctx, pair.before, () => ctx.openPair(pair, pair.before), 'Before')}
                ${renderTile(ctx, pair.after, () => ctx.openPair(pair, pair.after), 'After')}
              </div>`,
          )}
        </div>`
      : nothing}
    ${shown.length
      ? html`<div class="visual-grid">
          ${shown.map((visual) => renderTile(ctx, visual, () => ctx.open(visual)))}
        </div>`
      : nothing}
  </section>`;
}
