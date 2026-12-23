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
import type {
  HtmlPreviewMode,
  MediaPreviewBg,
  MediaPreviewZoom,
} from '../shared/media-preview-pane-model.js';
import type { InlineMediaPreviewKind } from '../shared/workspace-file-preview.js';

import type { SlotView } from './slot-view.js';
import { realPath } from './slot-view-model.js';

/** How a file tab shows its media. */
export interface SlotMediaView {
  bg: MediaPreviewBg;
  zoom: MediaPreviewZoom;
  rate: number;
  dimensions?: { width: number; height: number };
  duration?: number;
  loadError: string;
  previewMode: HtmlPreviewMode;
}

const DEFAULT_MEDIA: SlotMediaView = {
  bg: 'checker',
  zoom: 'fit',
  rate: 1,
  loadError: '',
  previewMode: 'preview',
};

export function slotViewMedia(view: Pick<SlotView, '_media'>, path: string): SlotMediaView {
  return view._media.get(path) ?? DEFAULT_MEDIA;
}

export function setSlotViewMedia(
  view: Pick<SlotView, '_media'>,
  path: string,
  changes: Partial<SlotMediaView>,
): void {
  view._media = new Map(view._media).set(path, { ...slotViewMedia(view, path), ...changes });
}

export function slotGatewayFileUrl(view: SlotView, path: string): string {
  return gatewayResourceUrl(
    `/api/file?slotId=${encodeURIComponent(view.slotId)}&path=${encodeURIComponent(path)}`,
  );
}

function renderSlotImageOrSvg(
  view: SlotView,
  filePath: string,
  kind: 'image' | 'svg',
  src: unknown,
  fileUrl: string,
): TemplateResult {
  const media = slotViewMedia(view, filePath);
  return renderImagePreviewPane({
    path: filePath,
    kind,
    src,
    bg: media.bg,
    zoom: media.zoom,
    dimensions: media.dimensions,
    loadError: media.loadError || undefined,
    downloadHref: fileUrl ? gatewayMediaSrc(fileUrl) : undefined,
    testIdPrefix: 'slot-media',
    onSelectBg: (bg) => setSlotViewMedia(view, filePath, { bg }),
    onSelectZoom: (zoom) => setSlotViewMedia(view, filePath, { zoom }),
    onDimensions: (width, height) =>
      setSlotViewMedia(view, filePath, { dimensions: { width, height } }),
    onLoadError: (loadError) => setSlotViewMedia(view, filePath, { loadError }),
  });
}

function renderSlotAudioOrVideo(
  view: SlotView,
  filePath: string,
  kind: 'audio' | 'video',
  fileUrl: string,
): TemplateResult {
  const media = slotViewMedia(view, filePath);
  return renderAudioVideoPreviewPane({
    path: filePath,
    kind,
    src: kind === 'video' ? gatewayVideoSrc(fileUrl) : gatewayMediaSrc(fileUrl),
    rate: media.rate,
    duration: media.duration,
    dimensions: media.dimensions,
    loadError: media.loadError || undefined,
    downloadHref: gatewayMediaSrc(fileUrl),
    testIdPrefix: 'slot-media',
    onSelectRate: (rate, el) => {
      setSlotViewMedia(view, filePath, { rate });
      if (el) el.playbackRate = rate;
    },
    onLoadedMetadata: (el) => {
      if (Number.isFinite(el.duration) && el.duration > 0)
        setSlotViewMedia(view, filePath, { duration: el.duration });
      if (kind === 'video') {
        const video = el as HTMLVideoElement;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          setSlotViewMedia(view, filePath, {
            dimensions: { width: video.videoWidth, height: video.videoHeight },
          });
        }
      }
    },
    onLoadError: (loadError) => setSlotViewMedia(view, filePath, { loadError }),
  });
}

export function renderSlotInlineMedia(
  view: SlotView,
  path: string,
  kind: InlineMediaPreviewKind,
  renderCodeViewer: () => TemplateResult,
): TemplateResult {
  const filePath = realPath(path);
  // A frozen branch file has no address of its own.
  const isBranchDiff = path !== filePath;
  const media = slotViewMedia(view, path);
  const fileUrl = isBranchDiff ? '' : slotGatewayFileUrl(view, path);
  const hasContent = view._fileDrafts.has(path) || view._files.has(path);
  const content = view._fileDrafts.get(path)?.editedContent ?? view._files.get(path) ?? '';

  if (kind === 'html') {
    const mode = media.previewMode;
    const loading = view._isLive && !hasContent;
    return renderHtmlPreviewPane({
      path: filePath,
      sanitizedHtml: !loading && mode === 'preview' ? isolatedArtifactHtml(content) : '',
      rawSource: content,
      mode,
      loading,
      downloadHref: fileUrl ? gatewayMediaSrc(fileUrl) : undefined,
      testIdPrefix: 'slot-media',
      onModeChange: (previewMode) => setSlotViewMedia(view, path, { previewMode }),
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
    loadError: media.loadError || undefined,
    downloadHref: gatewayMediaSrc(fileUrl),
    testIdPrefix: 'slot-media',
  });
}
