import { html, nothing, type TemplateResult } from 'lit';

import { inferMimeTypeFromPath } from '../../utils/artifact-file-types.js';

import {
  formatMediaByteSize,
  hasPlayableSource,
  type HtmlPreviewMode,
  mediaPathBasename,
  renderMediaDownloadLink,
} from './media-preview-pane-model.js';
import { renderPreviewFullscreenButton } from './preview-fullscreen-frame.js';

export interface PdfPreviewPaneContext {
  path: string;
  src: unknown;
  mimeType?: string;
  sizeBytes?: number;
  loadError?: string;
  downloadHref?: unknown;
  testIdPrefix?: string;
}

export function renderPdfPreviewPane(ctx: PdfPreviewPaneContext): TemplateResult {
  const prefix = ctx.testIdPrefix ?? 'media-preview';
  const base = mediaPathBasename(ctx.path);
  const mimeType = ctx.mimeType ?? 'application/pdf';
  const sizeText = formatMediaByteSize(ctx.sizeBytes);
  const badgePrefix = prefix === 'workspace' ? 'workspace-media' : prefix;
  const downloadHref = ctx.downloadHref ?? ctx.src;
  return html`<div class="media-pane media-pane--pdf" data-testid=${`${prefix}-pdf`}>
    <div class="media-toolbar">
      <span class="media-badge" data-testid=${`${badgePrefix}-mime`}>${mimeType}</span>
      ${sizeText
        ? html`<span class="media-badge" data-testid=${`${badgePrefix}-size`}>${sizeText}</span>`
        : nothing}
      <div class="media-meta-group">
        ${hasPlayableSource(downloadHref)
          ? html`<a
              class="media-action-link"
              data-testid="media-pdf-open"
              href=${downloadHref}
              target="_blank"
              rel="noopener noreferrer"
              >Open PDF</a
            >`
          : nothing}
        ${renderMediaDownloadLink(downloadHref, base, 'Download PDF')}
      </div>
    </div>
    ${ctx.loadError
      ? html`<div class="error" role="alert">${ctx.loadError}</div>`
      : hasPlayableSource(ctx.src)
        ? html`<div class="media-pdf-stage">
            <iframe
              class="media-pdf-frame"
              data-testid="media-pdf-frame"
              title=${base}
              src=${ctx.src}
            ></iframe>
          </div>`
        : html`<p class="empty">Loading PDF…</p>`}
  </div>`;
}

export function renderHtmlModeToggle(options: {
  mode: HtmlPreviewMode;
  onModeChange: (mode: HtmlPreviewMode) => void;
  groupClass?: string;
  buttonClass?: string;
}): TemplateResult {
  const { mode, onModeChange, groupClass = 'ws-segmented', buttonClass = '' } = options;
  const btnClass = (active: boolean) =>
    [buttonClass, active ? 'active' : ''].filter(Boolean).join(' ');
  return html`<div class=${groupClass} role="group" aria-label="HTML view mode">
    <button
      type="button"
      class=${btnClass(mode === 'preview')}
      data-testid="html-mode-preview"
      aria-pressed=${mode === 'preview'}
      @click=${() => onModeChange('preview')}
    >
      Preview
    </button>
    <button
      type="button"
      class=${btnClass(mode === 'source')}
      data-testid="html-mode-source"
      aria-pressed=${mode === 'source'}
      @click=${() => onModeChange('source')}
    >
      Source
    </button>
  </div>`;
}

export function renderSandboxedHtmlFrame(options: {
  title: string;
  sanitizedHtml: string;
  className?: string;
}): TemplateResult {
  return html`<iframe
    class=${options.className ?? 'media-html-frame'}
    data-testid="html-preview-frame"
    title=${options.title}
    sandbox="allow-popups allow-popups-to-escape-sandbox"
    referrerpolicy="no-referrer"
    .srcdoc=${options.sanitizedHtml}
  ></iframe>`;
}

export interface HtmlPreviewPaneContext {
  path: string;
  sanitizedHtml?: string;
  rawSource?: string;
  mode: HtmlPreviewMode;
  loading?: boolean;
  loadError?: string;
  sizeBytes?: number;
  downloadHref?: unknown;
  testIdPrefix?: string;
  onModeChange: (mode: HtmlPreviewMode) => void;
  onRetry?: () => void;
  renderSource?: () => TemplateResult;
}

export function renderHtmlPreviewPane(ctx: HtmlPreviewPaneContext): TemplateResult {
  const prefix = ctx.testIdPrefix ?? 'media-preview';
  const base = mediaPathBasename(ctx.path);
  const sizeText = formatMediaByteSize(ctx.sizeBytes);
  return html`<preview-fullscreen-frame .label=${ctx.path}
    ><div class="media-pane media-pane--html" data-testid=${`${prefix}-html`}>
      <div class="media-toolbar">
        ${renderHtmlModeToggle({ mode: ctx.mode, onModeChange: ctx.onModeChange })}
        <div class="media-meta-group">
          <span class="media-badge">text/html</span>
          ${sizeText ? html`<span class="media-badge">${sizeText}</span>` : nothing}
          ${renderMediaDownloadLink(ctx.downloadHref, base, 'Download HTML')}
          ${renderPreviewFullscreenButton({
            testId: 'html-preview-fullscreen',
            className: 'media-action-link',
          })}
        </div>
      </div>
      ${ctx.loadError
        ? html`<div class="error" role="alert">
            ${ctx.loadError}
            ${ctx.onRetry
              ? html` <button
                  type="button"
                  class="media-action-link"
                  data-testid="media-preview-retry"
                  @click=${ctx.onRetry}
                >
                  Retry
                </button>`
              : nothing}
          </div>`
        : ctx.loading
          ? html`<p class="empty">Loading HTML…</p>`
          : ctx.mode === 'source'
            ? ctx.renderSource
              ? html`<div class="media-source-host">${ctx.renderSource()}</div>`
              : html`<pre class="media-html-source" data-testid="html-source-view">
${ctx.rawSource ?? ''}</pre
                >`
            : html`<div class="media-html-stage">
                ${renderSandboxedHtmlFrame({
                  title: ctx.path,
                  sanitizedHtml: ctx.sanitizedHtml ?? '',
                })}
              </div>`}
    </div></preview-fullscreen-frame
  >`;
}

export interface MediaFallbackPaneContext {
  path: string;
  message?: string;
  mimeType?: string;
  sizeBytes?: number;
  downloadHref?: unknown;
  onRetry?: () => void;
}

export function renderMediaFallbackPane(ctx: MediaFallbackPaneContext): TemplateResult {
  const base = mediaPathBasename(ctx.path);
  const mimeType = ctx.mimeType ?? inferMimeTypeFromPath(ctx.path);
  const sizeText = formatMediaByteSize(ctx.sizeBytes);
  return html`<div class="media-pane media-pane--fallback" data-testid="media-preview-fallback">
    <div class="media-fallback-card">
      <div class="media-fallback-title" title=${ctx.path}>${base || ctx.path}</div>
      <div class="media-fallback-message">
        ${ctx.message ?? 'Binary file — inline preview is not available for this format.'}
      </div>
      ${mimeType || sizeText
        ? html`<div class="media-fallback-actions">
            ${mimeType ? html`<span class="media-badge">${mimeType}</span>` : nothing}
            ${sizeText ? html`<span class="media-badge">${sizeText}</span>` : nothing}
          </div>`
        : nothing}
      ${hasPlayableSource(ctx.downloadHref) || ctx.onRetry
        ? html`<div class="media-fallback-actions">
            ${renderMediaDownloadLink(ctx.downloadHref, base, 'Download file')}
            ${ctx.onRetry
              ? html`<button
                  type="button"
                  class="media-action-link"
                  data-testid="media-preview-retry"
                  @click=${ctx.onRetry}
                >
                  Retry
                </button>`
              : nothing}
          </div>`
        : nothing}
    </div>
  </div>`;
}
