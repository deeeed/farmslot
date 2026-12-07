import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type {
  NativeWorkerControlTarget,
  NativeWorkspaceMediaKind,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';
import {
  gatewayHttpFetch,
  gatewayHttpOrigin,
  gatewayResourceUrl,
  sameOriginGatewayHttpUrl,
} from '../../../utils/gateway-origin.js';
import { requiresGatewayMediaHeaders } from '../../shared/gateway-media-src.js';

import { formatByteSize, splitFilePath } from './workspace-tree.js';

export type WorkspaceMediaBg = 'checker' | 'dark' | 'light';
export type WorkspaceMediaZoom = 'fit' | 'actual';
export type WorkspaceSvgView = 'preview' | 'source';

export const AUDIO_PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2] as const;
export const VIDEO_PLAYBACK_RATES = [0.5, 1, 1.5, 2] as const;

const RASTER_IMAGE_RE = /\.(?:png|jpe?g|webp|gif|ico|avif)$/i;
const SVG_RE = /\.svg$/i;
const AUDIO_RE = /\.(?:wav|mp3|m4a|ogg|flac|aac|opus)$/i;
const VIDEO_RE = /\.(?:mp4|m4v|webm|mov)$/i;

export function isRasterImagePath(filePath: string): boolean {
  return RASTER_IMAGE_RE.test(filePath);
}

export function isSvgPath(filePath: string): boolean {
  return SVG_RE.test(filePath);
}

export function isAudioPath(filePath: string): boolean {
  return AUDIO_RE.test(filePath);
}

export function isVideoPath(filePath: string): boolean {
  return VIDEO_RE.test(filePath);
}

export function isBinaryMediaPath(filePath: string): boolean {
  return isRasterImagePath(filePath) || isAudioPath(filePath) || isVideoPath(filePath);
}

export function resolveSourceMediaKind(
  source: NativeWorkspaceReadResult | undefined,
): NativeWorkspaceMediaKind | undefined {
  if (!source) return undefined;
  if (source.mediaKind) return source.mediaKind;
  if (source.encoding === 'base64' && source.mimeType?.startsWith('image/')) return 'image';
  if (source.mimeType === 'image/svg+xml' || isSvgPath(source.path)) return 'svg';
  if (source.mimeType?.startsWith('audio/')) return 'audio';
  if (source.mimeType?.startsWith('video/')) return 'video';
  return undefined;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (typeof btoa === 'function') {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function formatMediaDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '';
  const rounded = Math.floor(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  const mm = String(minutes).padStart(hours > 0 ? 2 : 1, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function buildNativeWorkspaceMediaUrl(params: {
  sessionId: string;
  executionNodeId: string;
  path: string;
  worker?: NativeWorkerControlTarget;
}): string {
  const query = new URLSearchParams({
    sessionId: params.sessionId,
    executionNodeId: params.executionNodeId || 'local',
    path: params.path,
  });
  if (params.worker) {
    query.set('runId', params.worker.runId);
    query.set('contextId', params.worker.contextId);
    query.set('generation', params.worker.generation);
    query.set('leaseId', params.worker.leaseId);
  }
  return gatewayResourceUrl(`/api/native-workspace-file?${query.toString()}`);
}

export function needsAuthorizedMediaGrant(url: string): boolean {
  return requiresGatewayMediaHeaders(url);
}

export async function resolveNativeWorkspacePlaybackUrl(
  url: string,
  signal: AbortSignal,
): Promise<string> {
  if (!requiresGatewayMediaHeaders(url)) return url;
  const origin = gatewayHttpOrigin();
  const endpoint = new URL(url, origin);
  endpoint.searchParams.delete('token');
  endpoint.searchParams.delete('password');
  const response = await gatewayHttpFetch(endpoint.toString(), { method: 'POST', signal });
  if (!response.ok) {
    throw new Error(`Could not authorize workspace media (${response.status}).`);
  }
  const grant = (await response.json()) as { url?: string };
  signal.throwIfAborted();
  if (!grant.url) throw new Error('Gateway returned an invalid workspace media grant.');
  const playback = new URL(grant.url, endpoint);
  if (
    playback.origin !== endpoint.origin ||
    playback.pathname !== endpoint.pathname ||
    !playback.searchParams.has('mediaGrant')
  ) {
    throw new Error('Gateway returned an invalid workspace media URL.');
  }
  return sameOriginGatewayHttpUrl(playback.toString());
}

export interface ImagePreviewContext {
  source: NativeWorkspaceReadResult;
  kind: 'image' | 'svg';
  src: string;
  bg: WorkspaceMediaBg;
  zoom: WorkspaceMediaZoom;
  dimensions?: { width: number; height: number };
  loadError?: string;
  onSelectBg: (bg: WorkspaceMediaBg) => void;
  onSelectZoom: (zoom: WorkspaceMediaZoom) => void;
  onDimensions: (width: number, height: number) => void;
  onLoadError: (message: string) => void;
}

export function renderImageMediaPreview(ctx: ImagePreviewContext): TemplateResult {
  const { base } = splitFilePath(ctx.source.path);
  const sizeText = ctx.source.sizeBytes !== undefined ? formatByteSize(ctx.source.sizeBytes) : '';
  const dimText = ctx.dimensions ? `${ctx.dimensions.width} × ${ctx.dimensions.height}` : '';
  return html`<div class="media-pane" data-testid="workspace-image-preview">
    <div class="media-toolbar">
      <div class="ws-segmented" role="group" aria-label="Canvas background">
        ${(['checker', 'dark', 'light'] as const).map(
          (bg) =>
            html`<button
              type="button"
              aria-pressed=${ctx.bg === bg}
              data-testid=${`workspace-media-bg-${bg}`}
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
          data-testid="workspace-media-zoom-fit"
          @click=${() => ctx.onSelectZoom('fit')}
        >
          Fit
        </button>
        <button
          type="button"
          aria-pressed=${ctx.zoom === 'actual'}
          data-testid="workspace-media-zoom-actual"
          @click=${() => ctx.onSelectZoom('actual')}
        >
          100%
        </button>
      </div>
      <div class="media-meta-group">
        ${dimText
          ? html`<span class="media-badge" data-testid="workspace-media-dimensions"
              >${dimText}</span
            >`
          : nothing}
        ${ctx.source.mimeType
          ? html`<span class="media-badge" data-testid="workspace-media-mime"
              >${ctx.source.mimeType}</span
            >`
          : nothing}
        ${sizeText
          ? html`<span class="media-badge" data-testid="workspace-media-size">${sizeText}</span>`
          : nothing}
      </div>
    </div>
    ${ctx.loadError
      ? html`<div class="error" role="alert">${ctx.loadError}</div>`
      : html`<div
          class="media-stage media-bg-${ctx.bg} media-zoom-${ctx.zoom}"
          data-bg=${ctx.bg}
          data-zoom=${ctx.zoom}
        >
          ${ctx.src
            ? html`<img
                src=${ctx.src}
                alt=${base}
                @load=${(event: Event) => {
                  const img = event.currentTarget as HTMLImageElement;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    ctx.onDimensions(img.naturalWidth, img.naturalHeight);
                  }
                }}
                @error=${() => ctx.onLoadError('Unable to decode image preview.')}
              />`
            : html`<p class="empty">Loading image…</p>`}
        </div>`}
  </div>`;
}

export interface AudioVideoPreviewContext {
  source: NativeWorkspaceReadResult;
  kind: 'audio' | 'video';
  src: string;
  rate: number;
  duration?: number;
  dimensions?: { width: number; height: number };
  loadError?: string;
  onSelectRate: (rate: number, el: HTMLMediaElement | null) => void;
  onLoadedMetadata: (el: HTMLMediaElement) => void;
  onLoadError: (message: string) => void;
}

export function renderAudioVideoPreview(ctx: AudioVideoPreviewContext): TemplateResult {
  const { base } = splitFilePath(ctx.source.path);
  const rates = ctx.kind === 'audio' ? AUDIO_PLAYBACK_RATES : VIDEO_PLAYBACK_RATES;
  const durationText = formatMediaDuration(ctx.duration);
  const sizeText = ctx.source.sizeBytes !== undefined ? formatByteSize(ctx.source.sizeBytes) : '';
  const dimText =
    ctx.kind === 'video' && ctx.dimensions
      ? `${ctx.dimensions.width} × ${ctx.dimensions.height}`
      : '';
  const testId = ctx.kind === 'audio' ? 'workspace-audio-player' : 'workspace-video-player';
  return html`<div class="media-pane media-pane--av" data-testid=${testId}>
    <div class="media-toolbar">
      <div
        class="ws-segmented"
        role="group"
        aria-label="Playback speed"
        data-testid="workspace-media-rate"
      >
        ${rates.map(
          (rate) =>
            html`<button
              type="button"
              aria-pressed=${ctx.rate === rate}
              data-rate=${String(rate)}
              data-testid=${`workspace-media-rate-${rate}`}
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
          ? html`<span class="media-badge" data-testid="workspace-media-dimensions"
              >${dimText}</span
            >`
          : nothing}
        ${durationText
          ? html`<span class="media-badge" data-testid="workspace-media-duration"
              >${durationText}</span
            >`
          : nothing}
        ${ctx.source.mimeType
          ? html`<span class="media-badge" data-testid="workspace-media-mime"
              >${ctx.source.mimeType}</span
            >`
          : nothing}
        ${sizeText
          ? html`<span class="media-badge" data-testid="workspace-media-size">${sizeText}</span>`
          : nothing}
      </div>
    </div>
    ${ctx.loadError
      ? html`<div class="error" role="alert">${ctx.loadError}</div>`
      : ctx.kind === 'audio'
        ? html`<div class="media-audio-card">
            <div class="media-audio-title" title=${ctx.source.path}>${base}</div>
            ${ctx.src
              ? html`<audio
                  controls
                  preload="metadata"
                  src=${ctx.src}
                  @loadedmetadata=${(event: Event) => {
                    const el = event.currentTarget as HTMLAudioElement;
                    el.playbackRate = ctx.rate;
                    ctx.onLoadedMetadata(el);
                  }}
                  @error=${() => ctx.onLoadError('Unable to play audio file.')}
                ></audio>`
              : html`<p class="empty">Loading audio…</p>`}
          </div>`
        : html`<div class="media-video-stage">
            ${ctx.src
              ? html`<video
                  controls
                  playsinline
                  preload="metadata"
                  src=${ctx.src}
                  @loadedmetadata=${(event: Event) => {
                    const el = event.currentTarget as HTMLVideoElement;
                    el.playbackRate = ctx.rate;
                    ctx.onLoadedMetadata(el);
                  }}
                  @error=${() => ctx.onLoadError('Unable to play video file.')}
                ></video>`
              : html`<p class="empty">Loading video…</p>`}
          </div>`}
  </div>`;
}

export const nativeWorkspaceMediaStyles = css`
  .media-pane {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .media-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }
  .media-meta-group {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    margin-left: auto;
  }
  .media-badge {
    padding: 2px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #262640;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .media-stage {
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .media-stage.media-zoom-actual {
    align-items: flex-start;
    justify-content: flex-start;
  }
  .media-stage img {
    display: block;
    border-radius: 2px;
  }
  .media-stage.media-zoom-fit img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  .media-stage.media-zoom-actual img {
    width: auto;
    height: auto;
    max-width: none;
    max-height: none;
  }
  .media-bg-checker {
    background-color: #1a1a28;
    background-image:
      linear-gradient(45deg, #26263a 25%, transparent 25%),
      linear-gradient(-45deg, #26263a 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #26263a 75%),
      linear-gradient(-45deg, transparent 75%, #26263a 75%);
    background-size: 16px 16px;
    background-position:
      0 0,
      0 8px,
      8px -8px,
      -8px 0;
  }
  .media-bg-dark {
    background: #0d0d16;
  }
  .media-bg-light {
    background: #f3f4f6;
  }
  .media-audio-card {
    margin: 20px auto;
    padding: 16px;
    width: min(520px, calc(100% - 24px));
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #262640;
    border-radius: ${unsafeCSS(radii.md)};
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .media-audio-title {
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .media-audio-card audio {
    width: 100%;
    display: block;
  }
  .media-video-stage {
    flex: 1;
    min-height: 0;
    padding: 12px;
    background: #090910;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: auto;
  }
  .media-video-stage video {
    max-width: 100%;
    max-height: 100%;
    border-radius: 4px;
    background: #000;
  }
`;
