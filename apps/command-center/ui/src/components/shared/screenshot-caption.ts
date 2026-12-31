import { css, html, nothing, unsafeCSS } from 'lit';

import {
  type EvidenceReviewModel,
  type ScreenshotCaption,
  screenshotCaption,
  screenshotCaptionDetail,
} from '@farmslot/adapter-sdk/evidence';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

/** Reads captions by file path: an evidence model, or a view of one. */
export type CaptionSource = Pick<EvidenceReviewModel, 'screenshotCaption'>;

/** What the open evidence package recorded for this screenshot, else what its filename says. */
export function captionFor(path: string, model?: CaptionSource | null): ScreenshotCaption | null {
  return model ? model.screenshotCaption(path) : screenshotCaption(path);
}

/** A file's short name: a captioned screenshot's title, else its filename. */
export function evidenceLabel(path: string, model?: CaptionSource | null): string {
  return captionFor(path, model)?.title ?? (path.split('/').pop() || path);
}

/** `✓ Step 5/12 · 1.2 s`; empty when the capture has neither an outcome nor a detail. */
export function captionStatusText(caption: ScreenshotCaption): string {
  const mark = caption.ok === undefined ? '' : caption.ok ? '✓' : '✗';
  return [mark, screenshotCaptionDetail(caption)].filter(Boolean).join(' ');
}

/** The screenshot's title, outcome and step facts. It sits below the image, never over the app. */
export function renderScreenshotBar(caption: ScreenshotCaption | null, side = '') {
  if (!caption) return nothing;
  const { ok, title } = caption;
  const detail = screenshotCaptionDetail(caption);
  return html`<div class="shot-bar" data-testid="screenshot-bar">
    ${side ? html`<span class="shot-side">${side}</span>` : nothing}
    ${ok === undefined
      ? nothing
      : html`<span class=${`shot-outcome ${ok ? 'pass' : 'fail'}`}>${ok ? 'Pass' : 'Fail'}</span>`}
    <span class="shot-title">${title}</span>
    ${detail ? html`<span class="shot-detail">${detail}</span>` : nothing}
  </div>`;
}

/** One line under a thumbnail: the title, then the step facts. */
export function renderCaptionLines(caption: ScreenshotCaption | null) {
  if (!caption) return nothing;
  const tone = caption.ok === false ? colors.statusFail : colors.textSecondary;
  return html`<div
    data-testid="screenshot-caption"
    style="font-size:${fonts.sizeXs};color:${tone};overflow-wrap:anywhere;"
  >
    <strong style="color:${colors.textPrimary};">${caption.title}</strong>
    ${captionStatusText(caption)}
  </div>`;
}

export const screenshotBarStyles = css`
  .shot-bars {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr));
    flex-shrink: 0;
    border-top: 1px solid ${unsafeCSS(colors.textMuted)}22;
  }
  .shot-bar {
    display: flex;
    flex-wrap: wrap;
    flex-shrink: 0;
    align-items: baseline;
    justify-content: center;
    gap: 2px ${unsafeCSS(spacing.sm)};
    min-width: 0;
    padding: ${unsafeCSS(spacing.xs)} ${unsafeCSS(spacing.sm)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .shot-title {
    min-width: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .shot-side,
  .shot-detail {
    min-width: 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    overflow-wrap: anywhere;
  }
  .shot-outcome {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .shot-outcome.fail {
    color: ${unsafeCSS(colors.statusFail)};
  }
`;
