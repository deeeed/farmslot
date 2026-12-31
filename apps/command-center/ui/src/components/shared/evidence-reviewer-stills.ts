// The criterion's screenshots under it in the evidence review, each titled by its recorded step.
import { css, html, nothing, unsafeCSS } from 'lit';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

import { gatewayMediaSrc } from './gateway-media-src.js';
import type { LightboxItem } from './media-lightbox-types.js';
import {
  captionFor,
  type CaptionSource,
  captionStatusText,
  evidenceLabel,
} from './screenshot-caption.js';

export function renderReviewerStill(
  item: LightboxItem,
  captions: CaptionSource | null,
  selected: boolean,
  show: () => void,
) {
  const caption = captionFor(item.path, captions);
  return html`<button
    class=${`still${item.caption ? ' inspection' : ''}${caption ? ' captioned' : ''}`}
    aria-pressed=${selected}
    title=${item.caption ? `${item.caption}: ${item.path}` : item.path}
    @click=${show}
  >
    <img src=${gatewayMediaSrc(item.url)} alt=${evidenceLabel(item.path, captions)} />
    ${caption
      ? html`<span class="still-title">${caption.title}</span
          ><span class="muted">${captionStatusText(caption)}</span>`
      : nothing}
    ${item.caption ? html`<span class="muted">Inspection · not AC-bound</span>` : nothing}
  </button>`;
}

export const reviewerStillStyles = css`
  .stills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 0 ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
  }
  .still {
    width: 72px;
    height: 54px;
    padding: 0;
    overflow: hidden;
    background: #000;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 3px;
    cursor: pointer;
  }
  .still.inspection {
    width: 110px;
    height: 88px;
  }
  .still.captioned {
    width: 150px;
    height: auto;
    color: ${unsafeCSS(colors.textPrimary)};
    text-align: left;
  }
  .still.inspection img,
  .still.captioned img {
    display: block;
    height: 54px;
  }
  .still.inspection span,
  .still.captioned span {
    display: block;
    font-size: 10px;
    line-height: 13px;
    padding: 2px;
    overflow-wrap: anywhere;
  }
  .still.captioned .still-title {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
  }
  .still-video {
    display: flex;
    align-items: center;
    justify-content: center;
    color: ${unsafeCSS(colors.textSecondary)};
    font: inherit;
  }
  .still[aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .still img:not([src]) {
    color: transparent;
  }
  .still img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
`;
