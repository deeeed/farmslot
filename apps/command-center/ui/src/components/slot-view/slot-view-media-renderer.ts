import type { TemplateResult } from 'lit';

import { isolatedArtifactHtml } from '../../utils/artifact-html.js';
import { gatewayResourceUrl } from '../../utils/gateway-origin.js';
import { gatewayMediaSrc, gatewayVideoSrc } from '../shared/gateway-media-src.js';
import {
  renderAudioVideoPreviewPane,
  renderHtmlPreviewPane,
  renderImagePreviewPane,
  renderPdfPreviewPane,
  utf8ToBase64,
} from '../shared/media-preview-pane.js';
import type { InlineMediaPreviewKind } from '../shared/workspace-file-preview.js';

import type { SlotView } from './slot-view.js';

export function slotGatewayFileUrl(view: SlotView): string {
  return gatewayResourceUrl(
    `/api/file?slotId=${encodeURIComponent(view.slotId)}&path=${encodeURIComponent(view._activeFile)}`,
  );
}

function renderSlotImageOrSvg(
  view: SlotView,
  filePath: string,
  kind: 'image' | 'svg',
  src: unknown,
  fileUrl: string,
): TemplateResult {
  return renderImagePreviewPane({
    path: filePath,
    kind,
    src,
    bg: view._mediaBg ?? 'checker',
    zoom: view._mediaZoom ?? 'fit',
    dimensions: view._mediaDimensions,
    loadError: view._mediaLoadError || undefined,
    downloadHref: fileUrl ? gatewayMediaSrc(fileUrl) : undefined,
    testIdPrefix: 'slot-media',
    onSelectBg: (bg) => {
      view._mediaBg = bg;
    },
    onSelectZoom: (zoom) => {
      view._mediaZoom = zoom;
    },
    onDimensions: (width, height) => {
      view._mediaDimensions = { width, height };
    },
    onLoadError: (message) => {
      view._mediaLoadError = message;
    },
  });
}

function renderSlotAudioOrVideo(
  view: SlotView,
  filePath: string,
  kind: 'audio' | 'video',
  fileUrl: string,
): TemplateResult {
  return renderAudioVideoPreviewPane({
    path: filePath,
    kind,
    src: kind === 'video' ? gatewayVideoSrc(fileUrl) : gatewayMediaSrc(fileUrl),
    rate: view._mediaRate ?? 1,
    duration: view._mediaDuration,
    dimensions: view._mediaDimensions,
    loadError: view._mediaLoadError || undefined,
    downloadHref: gatewayMediaSrc(fileUrl),
    testIdPrefix: 'slot-media',
    onSelectRate: (rate, el) => {
      view._mediaRate = rate;
      if (el) el.playbackRate = rate;
    },
    onLoadedMetadata: (el) => {
      if (Number.isFinite(el.duration) && el.duration > 0) view._mediaDuration = el.duration;
      if (kind === 'video') {
        const video = el as HTMLVideoElement;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          view._mediaDimensions = { width: video.videoWidth, height: video.videoHeight };
        }
      }
    },
    onLoadError: (message) => {
      view._mediaLoadError = message;
    },
  });
}

export function renderSlotInlineMedia(
  view: SlotView,
  filePath: string,
  isBranchDiff: boolean,
  kind: InlineMediaPreviewKind,
  renderCodeViewer: () => TemplateResult,
): TemplateResult {
  const fileUrl = !isBranchDiff ? slotGatewayFileUrl(view) : '';
  const hasContent = view._fileDrafts.has(view._activeFile) || view._files.has(view._activeFile);
  const content =
    view._fileDrafts.get(view._activeFile)?.editedContent ??
    view._files.get(view._activeFile) ??
    '';

  if (kind === 'html') {
    const mode = view._previewMode ?? 'preview';
    const loading = view._isLive && !hasContent;
    return renderHtmlPreviewPane({
      path: filePath,
      sanitizedHtml: !loading && mode === 'preview' ? isolatedArtifactHtml(content) : '',
      rawSource: content,
      mode,
      loading,
      downloadHref: fileUrl ? gatewayMediaSrc(fileUrl) : undefined,
      testIdPrefix: 'slot-media',
      onModeChange: (nextMode) => {
        view._previewMode = nextMode;
      },
      renderSource: renderCodeViewer,
    });
  }

  if (kind === 'svg') {
    const src = hasContent
      ? `data:image/svg+xml;base64,${utf8ToBase64(content)}`
      : fileUrl
        ? gatewayMediaSrc(fileUrl)
        : '';
    return renderSlotImageOrSvg(view, filePath, 'svg', src, fileUrl);
  }

  if (isBranchDiff) return renderCodeViewer();
  if (kind === 'image')
    return renderSlotImageOrSvg(view, filePath, 'image', gatewayMediaSrc(fileUrl), fileUrl);
  if (kind === 'audio' || kind === 'video')
    return renderSlotAudioOrVideo(view, filePath, kind, fileUrl);

  return renderPdfPreviewPane({
    path: filePath,
    src: gatewayMediaSrc(fileUrl),
    loadError: view._mediaLoadError || undefined,
    downloadHref: gatewayMediaSrc(fileUrl),
    testIdPrefix: 'slot-media',
  });
}
