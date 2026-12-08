import { css, html, unsafeCSS } from 'lit';

import { spacing } from '../../styles/theme-tokens.js';
import type { MdFetchEntry } from '../../utils/markdown.js';
import { renderSafeHtml } from '../../utils/safe-html.js';

import type { GatewayMediaDocument } from './gateway-media-src.js';
import type { MediaLightboxTextPreviewKind } from './media-lightbox-preview-model.js';
import type { LightboxItem } from './media-lightbox-types.js';

export type HtmlPreviewMode = 'preview' | 'source';

export const mediaLightboxHtmlStyles = css`
  .ml-html-shell {
    gap: ${unsafeCSS(spacing.sm)};
  }
  .ml-html-toolbar-actions {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }
  .ml-segmented {
    display: inline-flex;
    gap: 4px;
  }
  .ml-error-message {
    max-width: 640px;
    padding: 0 24px;
    font-size: 14px;
    line-height: 1.5;
    text-align: center;
    overflow-wrap: anywhere;
  }
`;

export function clearTextPreviewCacheEntry(
  caches: {
    mdCache: Map<string, MdFetchEntry<string>>;
    mediaDocuments: Map<string, GatewayMediaDocument>;
    htmlBodies: Map<string, string>;
    htmlKeys: Map<string, string>;
    htmlPending: Set<string>;
  },
  cacheKey: string,
  kind: MediaLightboxTextPreviewKind,
): void {
  caches.mdCache.delete(cacheKey);
  caches.mediaDocuments.get(cacheKey)?.dispose();
  caches.mediaDocuments.delete(cacheKey);
  if (kind === 'html') {
    caches.htmlBodies.delete(cacheKey);
    caches.htmlKeys.delete(cacheKey);
    caches.htmlPending.delete(cacheKey);
  }
}

export function renderLightboxLoadError(error: string | undefined, onRetry: () => void) {
  return html`<div class="ml-fallback ml-broken" data-testid="artifact-load-error">
    <div class="ml-error-message">Failed to load: ${error || 'Unknown error'}</div>
    <button type="button" class="ml-btn" data-testid="artifact-retry" @click=${onRetry}>
      Retry
    </button>
  </div>`;
}

export function renderMarkdownLightboxItem(options: {
  item: LightboxItem;
  entry: MdFetchEntry<string> | undefined;
  rawHref: unknown;
  reportClaims: unknown;
  onRetry: () => void;
  onAnchorClick: (event: MouseEvent) => void;
}) {
  const { item, entry, rawHref, reportClaims, onRetry, onAnchorClick } = options;
  return html`<div class="ml-md-shell">
    ${reportClaims}
    <div class="ml-toolbar ml-md-toolbar">
      <span class="ml-count">${item.path}</span>
      <a class="ml-btn" href=${rawHref} target="_blank" rel="noopener">Open raw</a>
    </div>
    <div class="ml-md-body">
      ${entry?.status === 'loading' || !entry
        ? html`<div class="ml-fallback">Loading…</div>`
        : entry.status === 'err'
          ? renderLightboxLoadError(entry.error, onRetry)
          : html`<div class="ml-md-content" @click=${onAnchorClick}>
              ${renderSafeHtml(entry.data, { allowBlobUrls: true, allowTargetAttr: true })}
            </div>`}
    </div>
  </div>`;
}

export function renderJsonLightboxItem(options: {
  item: LightboxItem;
  entry: MdFetchEntry<string> | undefined;
  rawHref: unknown;
  onRetry: () => void;
}) {
  const { item, entry, rawHref, onRetry } = options;
  return html`<div class="ml-md-shell">
    <div class="ml-toolbar ml-md-toolbar">
      <span class="ml-count">${item.path}</span>
      <a class="ml-btn" href=${rawHref} target="_blank" rel="noopener">Open raw</a>
    </div>
    <div class="ml-md-body">
      ${entry?.status === 'loading' || !entry
        ? html`<div class="ml-fallback">Loading…</div>`
        : entry.status === 'err'
          ? renderLightboxLoadError(entry.error, onRetry)
          : html`<pre class="ml-json-content">${entry.data}</pre>`}
    </div>
  </div>`;
}

export interface HtmlLightboxRenderOptions {
  item: LightboxItem;
  entry: MdFetchEntry<string> | undefined;
  rawSource: string | undefined;
  mode: HtmlPreviewMode;
  downloadHref: unknown;
  reportClaims: unknown;
  onModeChange: (mode: HtmlPreviewMode) => void;
  onRetry: () => void;
}

export function renderHtmlLightboxItem(options: HtmlLightboxRenderOptions) {
  const { item, entry, rawSource, mode, downloadHref, reportClaims, onModeChange, onRetry } =
    options;
  return html`<div class="ml-html-shell">
    ${reportClaims}
    <div class="ml-toolbar ml-md-toolbar">
      <span class="ml-count">${item.path}</span>
      <div class="ml-html-toolbar-actions">
        <div class="ml-segmented" role="group" aria-label="HTML view mode">
          <button
            type="button"
            class="ml-btn ${mode === 'preview' ? 'active' : ''}"
            data-testid="html-mode-preview"
            aria-pressed=${mode === 'preview'}
            @click=${() => onModeChange('preview')}
          >
            Preview
          </button>
          <button
            type="button"
            class="ml-btn ${mode === 'source' ? 'active' : ''}"
            data-testid="html-mode-source"
            aria-pressed=${mode === 'source'}
            @click=${() => onModeChange('source')}
          >
            Source
          </button>
        </div>
        <a class="ml-btn" href=${downloadHref} download=${item.path.split('/').pop()}
          >Download HTML</a
        >
      </div>
    </div>
    ${entry?.status === 'ok'
      ? mode === 'source'
        ? html`<div class="ml-md-body">
            <pre class="ml-json-content" data-testid="html-source-view">${rawSource ?? ''}</pre>
          </div>`
        : html`<iframe
            class="ml-html-frame"
            data-testid="html-preview-frame"
            title=${item.path}
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerpolicy="no-referrer"
            .srcdoc=${entry.data}
          ></iframe>`
      : entry?.status === 'err'
        ? renderLightboxLoadError(entry.error, onRetry)
        : html`<div class="ml-fallback">Loading HTML…</div>`}
  </div>`;
}
