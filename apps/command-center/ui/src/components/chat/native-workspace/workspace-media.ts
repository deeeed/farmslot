import { css, html, type TemplateResult, unsafeCSS } from 'lit';

import type {
  NativeWorkerControlTarget,
  NativeWorkspaceListResult,
  NativeWorkspaceMediaKind,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import { colors } from '../../../styles/theme-tokens.js';
import { isolatedArtifactHtml } from '../../../utils/artifact-html.js';
import { gatewayResourceUrl, mintGatewayMediaGrantUrl } from '../../../utils/gateway-origin.js';
import { requiresGatewayMediaHeaders } from '../../shared/gateway-media-src.js';
import {
  markdownDocumentStyles,
  type MarkdownDocumentView,
  renderMarkdownDocumentBody,
} from '../../shared/markdown-document-preview.js';
import {
  AUDIO_PLAYBACK_RATES,
  formatMediaDuration,
  type HtmlPreviewMode,
  type MediaPreviewBg,
  type MediaPreviewZoom,
  renderAudioVideoPreviewPane,
  renderHtmlPreviewPane,
  renderImagePreviewPane,
  renderMediaFallbackPane,
  renderPdfPreviewPane,
  utf8ToBase64,
  VIDEO_PLAYBACK_RATES,
} from '../../shared/media-preview-pane.js';
import { mediaPreviewPaneStyles } from '../../shared/media-preview-pane-styles.js';
import {
  classifyWorkspaceFile,
  dispatchWorkspaceFilePreview,
  isAudioPath,
  isBinaryMediaPath,
  isHtmlPath,
  isPdfPath,
  isRasterImagePath,
  isSvgPath,
  isVideoPath,
} from '../../shared/workspace-file-preview.js';

export type WorkspaceMediaBg = MediaPreviewBg;
export type WorkspaceMediaZoom = MediaPreviewZoom;
export type WorkspaceSvgView = HtmlPreviewMode;
export type WorkspaceHtmlView = HtmlPreviewMode;

export {
  AUDIO_PLAYBACK_RATES,
  formatMediaDuration,
  isAudioPath,
  isBinaryMediaPath,
  isHtmlPath,
  isPdfPath,
  isRasterImagePath,
  isSvgPath,
  isVideoPath,
  utf8ToBase64,
  VIDEO_PLAYBACK_RATES,
};

const directoryPreviewStyles = css`
  .ws-directory {
    padding: 10px 14px;
  }
  .ws-directory-head {
    margin: 0 0 8px;
    color: ${unsafeCSS(colors.textMuted)};
    overflow-wrap: anywhere;
  }
  .ws-directory-list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .ws-directory-entry {
    width: 100%;
    padding: 3px 6px;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .ws-directory-entry:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .ws-directory-entry[data-kind='directory'] {
    color: ${unsafeCSS(colors.accentHover)};
  }
`;

export const nativeWorkspaceMediaStyles = [
  mediaPreviewPaneStyles,
  directoryPreviewStyles,
  markdownDocumentStyles,
];

export function resolveSourceMediaKind(
  source: NativeWorkspaceReadResult | undefined,
): Exclude<NativeWorkspaceMediaKind, 'pdf'> | undefined {
  if (!source) return undefined;
  const classified = classifyWorkspaceFile(source);
  if (
    classified === 'image' ||
    classified === 'svg' ||
    classified === 'audio' ||
    classified === 'video'
  ) {
    return classified;
  }
  return undefined;
}

export function buildNativeWorkspaceMediaUrl(params: {
  sessionId: string;
  executionNodeId: string;
  path: string;
  worker?: NativeWorkerControlTarget;
  external?: boolean;
}): string {
  const query = new URLSearchParams({
    sessionId: params.sessionId,
    executionNodeId: params.executionNodeId || 'local',
    path: params.path,
  });
  if (params.external) query.set('external', '1');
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
  return mintGatewayMediaGrantUrl(url, signal);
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
  return renderImagePreviewPane({
    path: ctx.source.path,
    kind: ctx.kind,
    src: ctx.src,
    mimeType: ctx.source.mimeType,
    sizeBytes: ctx.source.sizeBytes,
    bg: ctx.bg,
    zoom: ctx.zoom,
    dimensions: ctx.dimensions,
    loadError: ctx.loadError,
    testIdPrefix: 'workspace',
    onSelectBg: ctx.onSelectBg,
    onSelectZoom: ctx.onSelectZoom,
    onDimensions: ctx.onDimensions,
    onLoadError: ctx.onLoadError,
  });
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
  return renderAudioVideoPreviewPane({
    path: ctx.source.path,
    kind: ctx.kind,
    src: ctx.src,
    mimeType: ctx.source.mimeType,
    sizeBytes: ctx.source.sizeBytes,
    rate: ctx.rate,
    duration: ctx.duration,
    dimensions: ctx.dimensions,
    loadError: ctx.loadError,
    testIdPrefix: 'workspace',
    onSelectRate: ctx.onSelectRate,
    onLoadedMetadata: ctx.onLoadedMetadata,
    onLoadError: ctx.onLoadError,
  });
}

export interface NativeWorkspaceSourceContext {
  source: NativeWorkspaceReadResult;
  line: number;
  markdownView: MarkdownDocumentView;
  svgView: WorkspaceSvgView;
  htmlView: WorkspaceHtmlView;
  csvPreview?: TemplateResult;
  bg: WorkspaceMediaBg;
  zoom: WorkspaceMediaZoom;
  rate: number;
  duration?: number;
  dimensions?: { width: number; height: number };
  loadError?: string;
  resolveSrc: () => string;
  onOpenEntry: (path: string) => void;
  onSelectBg: (bg: WorkspaceMediaBg) => void;
  onSelectZoom: (zoom: WorkspaceMediaZoom) => void;
  onSelectHtmlView: (mode: WorkspaceHtmlView) => void;
  onDimensions: (width: number, height: number) => void;
  onSelectRate: (rate: number, el: HTMLMediaElement | null) => void;
  onLoadedMetadata: (kind: 'audio' | 'video', el: HTMLMediaElement) => void;
  onLoadError: (message: string) => void;
}

function renderDirectoryPreview(
  path: string,
  listing: NativeWorkspaceListResult,
  onOpen: (path: string) => void,
): TemplateResult {
  const count = `${listing.entries.length}${listing.truncated ? '+' : ''}`;
  return html`<div class="ws-directory" data-testid="workspace-directory">
    <p class="ws-directory-head">Folder ${path} · ${count} entries</p>
    ${listing.entries.length
      ? html`<ul class="ws-directory-list">
          ${listing.entries.map(
            (entry) =>
              html`<li>
                <button
                  type="button"
                  class="ws-directory-entry"
                  data-testid="workspace-directory-entry"
                  data-kind=${entry.directory ? 'directory' : 'file'}
                  title=${entry.path}
                  @click=${() => onOpen(entry.path)}
                >
                  ${entry.name}${entry.directory ? '/' : ''}
                </button>
              </li>`,
          )}
        </ul>`
      : html`<p class="empty">This folder is empty.</p>`}
  </div>`;
}

export function renderNativeWorkspaceSource(ctx: NativeWorkspaceSourceContext): TemplateResult {
  const { source } = ctx;
  if (source.directory)
    return renderDirectoryPreview(source.path, source.directory, ctx.onOpenEntry);
  if (ctx.csvPreview) return ctx.csvPreview;
  const renderCode = (line = ctx.line) =>
    html`<pierre-file-view
      .path=${source.path}
      .content=${source.content}
      .line=${line}
    ></pierre-file-view>`;

  return dispatchWorkspaceFilePreview(
    source,
    {
      line: ctx.line,
      svgView: ctx.svgView,
      htmlView: ctx.htmlView,
      markdownView: ctx.markdownView,
    },
    {
      media: (kind) => {
        if (kind === 'image' || kind === 'svg') {
          return renderImageMediaPreview({
            source,
            kind,
            src: ctx.resolveSrc(),
            bg: ctx.bg,
            zoom: ctx.zoom,
            dimensions: ctx.dimensions,
            loadError: ctx.loadError,
            onSelectBg: ctx.onSelectBg,
            onSelectZoom: ctx.onSelectZoom,
            onDimensions: ctx.onDimensions,
            onLoadError: ctx.onLoadError,
          });
        }
        if (kind === 'audio' || kind === 'video') {
          return renderAudioVideoPreview({
            source,
            kind,
            src: ctx.resolveSrc(),
            rate: ctx.rate,
            duration: ctx.duration,
            dimensions: ctx.dimensions,
            loadError: ctx.loadError,
            onSelectRate: ctx.onSelectRate,
            onLoadedMetadata: (el) => ctx.onLoadedMetadata(kind, el),
            onLoadError: ctx.onLoadError,
          });
        }
        if (kind === 'pdf') {
          const src = ctx.resolveSrc();
          return renderPdfPreviewPane({
            path: source.path,
            src,
            mimeType: source.mimeType,
            sizeBytes: source.sizeBytes,
            loadError: ctx.loadError,
            downloadHref: src,
            testIdPrefix: 'workspace',
          });
        }
        return renderHtmlPreviewPane({
          path: source.path,
          sanitizedHtml: ctx.htmlView === 'preview' ? isolatedArtifactHtml(source.content) : '',
          rawSource: source.content,
          mode: ctx.htmlView,
          sizeBytes: source.sizeBytes,
          testIdPrefix: 'workspace',
          onModeChange: ctx.onSelectHtmlView,
          renderSource: () => renderCode(0),
        });
      },
      markdown: () =>
        renderMarkdownDocumentBody({
          markdown: source.content,
          testId: 'workspace-markdown',
        }),
      code: () => renderCode(ctx.line),
      binary: () =>
        renderMediaFallbackPane({
          path: source.path,
          mimeType: source.mimeType,
          sizeBytes: source.sizeBytes,
          downloadHref: ctx.resolveSrc(),
        }),
    },
  );
}
