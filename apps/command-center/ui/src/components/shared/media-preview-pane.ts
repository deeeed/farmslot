import { html, nothing, type TemplateResult } from 'lit';

import { inferMimeTypeFromPath } from '../../utils/artifact-file-types.js';

import { renderImageSkeleton } from './loading-skeletons.js';
import {
  AUDIO_PLAYBACK_RATES,
  formatMediaByteSize,
  formatMediaDuration,
  hasPlayableSource,
  mediaPathBasename,
  type MediaPreviewBg,
  type MediaPreviewZoom,
  renderMediaDownloadLink,
  VIDEO_PLAYBACK_RATES,
} from './media-preview-pane-model.js';

export {
  type HtmlPreviewPaneContext,
  type MediaFallbackPaneContext,
  type PdfPreviewPaneContext,
  renderHtmlModeToggle,
  renderHtmlPreviewPane,
  renderMediaFallbackPane,
  renderPdfPreviewPane,
  renderSandboxedHtmlFrame,
} from './media-preview-pane-documents.js';
export {
  AUDIO_PLAYBACK_RATES,
  formatMediaByteSize,
  formatMediaDuration,
  type HtmlPreviewMode,
  mediaPathBasename,
  type MediaPreviewBg,
  type MediaPreviewZoom,
  SANDBOXED_HTML_IFRAME_SANDBOX,
  utf8ToBase64,
  VIDEO_PLAYBACK_RATES,
} from './media-preview-pane-model.js';

export interface ImagePreviewPaneContext {
  path: string;
  kind: 'image' | 'svg';
  src: unknown;
  mimeType?: string;
  sizeBytes?: number;
  bg: MediaPreviewBg;
  zoom: MediaPreviewZoom;
  dimensions?: { width: number; height: number };
  loadError?: string;
  downloadHref?: unknown;
  testIdPrefix?: string;
  onSelectBg: (bg: MediaPreviewBg) => void;
  onSelectZoom: (zoom: MediaPreviewZoom) => void;
  onDimensions?: (width: number, height: number) => void;
  onLoadError?: (message: string) => void;
}

export function renderImagePreviewPane(ctx: ImagePreviewPaneContext): TemplateResult {
  const prefix = ctx.testIdPrefix ?? 'media-preview';
  const base = mediaPathBasename(ctx.path);
  const mimeType = ctx.mimeType ?? inferMimeTypeFromPath(ctx.path);
  const sizeText = formatMediaByteSize(ctx.sizeBytes);
  const dimText = ctx.dimensions ? `${ctx.dimensions.width} × ${ctx.dimensions.height}` : '';
  const rootTestId = prefix === 'workspace' ? 'workspace-image-preview' : `${prefix}-image`;
  const badgePrefix = prefix === 'workspace' ? 'workspace-media' : prefix;
  return html`<div class="media-pane" data-testid="${rootTestId}">
    <div class="media-toolbar">
      <div class="ws-segmented" role="group" aria-label="Canvas background">
        ${(['checker', 'dark', 'light'] as const).map(
          (bg) =>
            html`<button
              type="button"
              aria-pressed=${ctx.bg === bg}
              data-testid=${`${badgePrefix}-bg-${bg}`}
              @click=${() => ctx.onSelectBg(bg)}
            >
              ${bg === 'checker' ? 'Checker' : bg === 'dark' ? 'Dark' : 'Light'}
            </button>`,
        )}
      </div>
      <div class="ws-segmented" role="group" aria-label="Image zoom">
        <button
          type="button"
          aria-pressed=${ctx.zoom === 'fit'}
          data-testid="${badgePrefix}-zoom-fit"
          @click=${() => ctx.onSelectZoom('fit')}
        >
          Fit
        </button>
        <button
          type="button"
          aria-pressed=${ctx.zoom === 'actual'}
          data-testid="${badgePrefix}-zoom-actual"
          @click=${() => ctx.onSelectZoom('actual')}
        >
          100%
        </button>
      </div>
      <div class="media-meta-group">
        ${dimText
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-dimensions`}
              >${dimText}</span
            >`
          : nothing}
        ${mimeType
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-mime`}>${mimeType}</span>`
          : nothing}
        ${sizeText
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-size`}>${sizeText}</span>`
          : nothing}
        ${renderMediaDownloadLink(ctx.downloadHref, base)}
      </div>
    </div>
    ${ctx.loadError
      ? html`<div class="error" role="alert">${ctx.loadError}</div>`
      : html`<div
          class="media-stage media-bg-${ctx.bg} media-zoom-${ctx.zoom}"
          data-bg=${ctx.bg}
          data-zoom=${ctx.zoom}
        >
          ${hasPlayableSource(ctx.src)
            ? html`<img
                src=${ctx.src}
                alt=${base}
                @load=${(event: Event) => {
                  const img = event.currentTarget as HTMLImageElement;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    ctx.onDimensions?.(img.naturalWidth, img.naturalHeight);
                  }
                }}
                @error=${() => ctx.onLoadError?.('Unable to decode image preview.')}
              />`
            : renderImageSkeleton('Loading image')}
        </div>`}
  </div>`;
}

export interface AudioVideoPreviewPaneContext {
  path: string;
  kind: 'audio' | 'video';
  src: unknown;
  mimeType?: string;
  sizeBytes?: number;
  rate: number;
  duration?: number;
  dimensions?: { width: number; height: number };
  loadError?: string;
  downloadHref?: unknown;
  testIdPrefix?: string;
  onSelectRate: (rate: number, el: HTMLMediaElement | null) => void;
  onLoadedMetadata?: (el: HTMLMediaElement) => void;
  onLoadError?: (message: string) => void;
}

export function renderAudioVideoPreviewPane(ctx: AudioVideoPreviewPaneContext): TemplateResult {
  const prefix = ctx.testIdPrefix ?? 'media-preview';
  const base = mediaPathBasename(ctx.path);
  const mimeType = ctx.mimeType ?? inferMimeTypeFromPath(ctx.path);
  const rates = ctx.kind === 'audio' ? AUDIO_PLAYBACK_RATES : VIDEO_PLAYBACK_RATES;
  const durationText = formatMediaDuration(ctx.duration);
  const sizeText = formatMediaByteSize(ctx.sizeBytes);
  const dimText =
    ctx.kind === 'video' && ctx.dimensions
      ? `${ctx.dimensions.width} × ${ctx.dimensions.height}`
      : '';
  const rootTestId =
    prefix === 'workspace'
      ? ctx.kind === 'audio'
        ? 'workspace-audio-player'
        : 'workspace-video-player'
      : `${prefix}-${ctx.kind}`;
  const badgePrefix = prefix === 'workspace' ? 'workspace-media' : prefix;
  return html`<div class="media-pane media-pane--av" data-testid=${rootTestId}>
    <div class="media-toolbar">
      <div
        class="ws-segmented"
        role="group"
        aria-label="Playback speed"
        data-testid=${`${badgePrefix}-rate`}
      >
        ${rates.map(
          (rate) =>
            html`<button
              type="button"
              aria-pressed=${ctx.rate === rate}
              data-rate=${String(rate)}
              data-testid=${`${badgePrefix}-rate-${rate}`}
              @click=${(event: Event) => {
                const card = (event.currentTarget as HTMLElement).closest('.media-pane');
                const mediaEl = card?.querySelector<HTMLMediaElement>(ctx.kind) ?? null;
                ctx.onSelectRate(rate, mediaEl);
              }}
            >
              ${rate}×
            </button>`,
        )}
      </div>
      <div class="media-meta-group">
        ${dimText
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-dimensions`}
              >${dimText}</span
            >`
          : nothing}
        ${durationText
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-duration`}
              >${durationText}</span
            >`
          : nothing}
        ${mimeType
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-mime`}>${mimeType}</span>`
          : nothing}
        ${sizeText
          ? html`<span class="media-badge" data-testid=${`${badgePrefix}-size`}>${sizeText}</span>`
          : nothing}
        ${renderMediaDownloadLink(ctx.downloadHref, base)}
      </div>
    </div>
    ${ctx.loadError
      ? html`<div class="error" role="alert">${ctx.loadError}</div>`
      : ctx.kind === 'audio'
        ? html`<div class="media-audio-card">
            <div class="media-audio-title" title=${ctx.path}>${base}</div>
            ${hasPlayableSource(ctx.src)
              ? html`<audio
                  controls
                  preload="metadata"
                  src=${ctx.src}
                  @loadedmetadata=${(event: Event) => {
                    const el = event.currentTarget as HTMLAudioElement;
                    el.playbackRate = ctx.rate;
                    ctx.onLoadedMetadata?.(el);
                  }}
                  @error=${() => ctx.onLoadError?.('Unable to play audio file.')}
                ></audio>`
              : html`<p class="empty">Loading audio…</p>`}
          </div>`
        : html`<div class="media-video-stage">
            ${hasPlayableSource(ctx.src)
              ? html`<video
                  controls
                  playsinline
                  preload="metadata"
                  src=${ctx.src}
                  @loadedmetadata=${(event: Event) => {
                    const el = event.currentTarget as HTMLVideoElement;
                    el.playbackRate = ctx.rate;
                    ctx.onLoadedMetadata?.(el);
                  }}
                  @error=${() => ctx.onLoadError?.('Unable to play video file.')}
                ></video>`
              : html`<p class="empty">Loading video…</p>`}
          </div>`}
  </div>`;
}

export interface InlineMediaElementOptions {
  kind: 'image' | 'video' | 'audio';
  src: unknown;
  alt: string;
  className?: string;
  style?: string;
  hidden?: boolean;
  loading?: 'lazy' | 'eager';
  muted?: boolean;
  onLoad?: () => void;
  onError?: () => void;
}

/** Shared compact inline media element for interactive cards and artifact previews. */
export function renderInlineMediaElement(options: InlineMediaElementOptions): TemplateResult {
  const classes = [options.className, options.hidden ? 'media-hidden' : '']
    .filter(Boolean)
    .join(' ');
  if (options.kind === 'video') {
    return html`<video
      class=${classes || nothing}
      style=${options.style || nothing}
      src=${options.src}
      controls
      playsinline
      ?muted=${Boolean(options.muted)}
      preload="metadata"
      @loadeddata=${() => options.onLoad?.()}
      @error=${() => options.onError?.()}
    ></video>`;
  }
  if (options.kind === 'audio') {
    return html`<audio
      class=${classes || nothing}
      style=${options.style || nothing}
      src=${options.src}
      controls
      preload="metadata"
      @loadeddata=${() => options.onLoad?.()}
      @error=${() => options.onError?.()}
    ></audio>`;
  }
  return html`<img
    class=${classes || nothing}
    style=${options.style || nothing}
    src=${options.src}
    alt=${options.alt}
    loading=${options.loading ?? nothing}
    @load=${() => options.onLoad?.()}
    @error=${() => options.onError?.()}
  />`;
}
