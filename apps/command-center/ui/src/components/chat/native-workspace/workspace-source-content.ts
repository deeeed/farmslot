import type { NativeWorkspaceReadResult } from '@farmslot/protocol';

import { isTabularPath } from '../../shared/workspace-file-preview.js';

import {
  getLoadedCsvPreviewRenderer,
  hasCsvPreviewLoadFailed,
  renderPendingCsvPreview,
} from './workspace-csv-loader.js';
import { renderNativeWorkspaceSource } from './workspace-media.js';
import type { WorkspacePresenterActions, WorkspacePresenterState } from './workspace-presenter.js';

/** What the content of one file needs, whoever shows it. */
type SourceContentState = Pick<
  WorkspacePresenterState,
  | 'mediaState'
  | 'mediaTarget'
  | 'line'
  | 'markdownView'
  | 'svgView'
  | 'htmlView'
  | 'csvView'
  | 'mediaBg'
  | 'mediaZoom'
>;
type SourceContentActions = Pick<
  WorkspacePresenterActions,
  | 'onOpenExternalPath'
  | 'onOpenPath'
  | 'onSelectMediaBg'
  | 'onSelectMediaZoom'
  | 'onSelectHtmlView'
  | 'onSelectCsvView'
  | 'onRequestUpdate'
>;

export function renderSourceContent(
  state: SourceContentState,
  actions: SourceContentActions,
  source: NativeWorkspaceReadResult,
) {
  const media = state.mediaState;
  const target = state.mediaTarget;
  const wantsCsvTable =
    !source.directory &&
    (state.csvView ?? 'table') === 'table' &&
    !(state.line > 0) &&
    !hasCsvPreviewLoadFailed() &&
    isTabularPath(source.path);
  const csvRenderer = wantsCsvTable ? getLoadedCsvPreviewRenderer() : undefined;
  const csvPreview = wantsCsvTable
    ? csvRenderer
      ? csvRenderer({
          path: source.path,
          content: source.content,
          onSwitchRaw: () => actions.onSelectCsvView('raw'),
        })
      : renderPendingCsvPreview()
    : undefined;
  return renderNativeWorkspaceSource({
    source,
    line: state.line,
    markdownView: state.markdownView,
    svgView: state.svgView ?? 'preview',
    htmlView: state.htmlView ?? 'preview',
    csvPreview,
    bg: state.mediaBg ?? 'checker',
    zoom: state.mediaZoom ?? 'fit',
    rate: media.rate,
    duration: media.duration,
    dimensions: media.dimensions,
    loadError: media.loadError || undefined,
    resolveSrc: () => media.resolveSrc(target, source),
    onOpenEntry: (path) =>
      /^~?\//.test(path) ? actions.onOpenExternalPath(path) : actions.onOpenPath(path),
    onSelectBg: actions.onSelectMediaBg,
    onSelectZoom: actions.onSelectMediaZoom,
    onSelectHtmlView: actions.onSelectHtmlView,
    onDimensions: (width, height) => {
      media.dimensions = { width, height };
      media.markLoaded();
      actions.onRequestUpdate();
    },
    onSelectRate: (rate, el) => {
      media.rate = rate;
      if (el) el.playbackRate = rate;
      actions.onRequestUpdate();
    },
    onLoadedMetadata: (kind, el) => {
      if (Number.isFinite(el.duration) && el.duration > 0) media.duration = el.duration;
      if (kind === 'video') {
        const video = el as HTMLVideoElement;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          media.dimensions = { width: video.videoWidth, height: video.videoHeight };
        }
      }
      media.markLoaded();
      actions.onRequestUpdate();
    },
    onLoadError: (message) => media.handleLoadError(target, source, message),
  });
}
