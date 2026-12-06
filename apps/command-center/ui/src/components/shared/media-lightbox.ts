// <media-lightbox> — Shared fullscreen artifact viewer.
// Single mode: zoom, pan, keyboard nav, filmstrip.
// Compare mode: image slider overlay + synced two-pane video.
// Used by family-observability and review-workspace.
import { html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { ref } from 'lit/directives/ref.js';

import {
  type EvidenceReviewModel,
  type EvidenceReviewPlaybackEffect,
  formatEvidenceReviewVideoTime,
  restoreRecordingTimeMs,
} from '@farmslot/adapter-sdk/evidence';
import type { RecipeRecordingMarker, RecipeRecordingTimelineDocument } from '@farmslot/protocol';
import { buildArtifactUrlResolver } from '@farmslot/review-dispatch';

import '../diff-viewer/diff-review.js';

import { isolatedArtifactHtml } from '../../utils/artifact-html.js';
import { type ArtifactKind, artifactKind } from '../../utils/artifact-kind.js';
import { rewriteMarkdownArtifactUrls } from '../../utils/artifact-markdown.js';
import { gatewayHttpFetch } from '../../utils/gateway-origin.js';
import { putCapped } from '../../utils/markdown.js';
import { renderSafeHtml } from '../../utils/safe-html.js';
import {
  clampSidebarWidth,
  SIDEBAR_PANEL_FIELD,
  SIDEBAR_WIDTH_FIELD,
} from '../../utils/sidebar-view-state.js';
import { splitUnifiedDiff, type UnifiedDiffSplit } from '../../utils/unified-diff.js';
import { browserViewState } from '../../utils/view-state.js';
import {
  acceptancePanelStyles,
  renderAcceptancePanel,
} from '../progress-tracker/acceptance-panel.js';

import { DiffTestFilterController } from './diff-test-filter-controller.js';
import { GatewayMediaDocument, gatewayMediaSrc, gatewayVideoSrc } from './gateway-media-src.js';
import { loadLightboxEvidence } from './media-lightbox-evidence-source.js';
import {
  isVideoLightboxItem,
  lightboxReportArtifactResolver,
  mediaLightboxFileType,
  mediaLightboxFileTypeBadge,
  toggleBlinkCompareLayout,
  toggleBlinkCompareSide,
  verifyExpectedDiffBytes,
} from './media-lightbox-model.js';
import {
  formatLightboxTextPreview,
  type MediaLightboxTextPreviewKind,
} from './media-lightbox-preview-model.js';
import { MD_CACHE_LIMIT, MediaLightboxState } from './media-lightbox-state.js';
import { mediaLightboxStyles } from './media-lightbox-styles.js';
import type { LightboxItem, LightboxPair, LightboxSelection } from './media-lightbox-types.js';

interface LightboxEvidenceState {
  data?: RecipeRecordingTimelineDocument;
  model?: EvidenceReviewModel;
  error?: string;
  sourceModel?: EvidenceReviewModel;
}

@customElement('media-lightbox')
export class MediaLightbox extends MediaLightboxState {
  @property({ type: Boolean }) autoplay = true;

  private readonly _mediaDocuments = new Map<string, GatewayMediaDocument>();
  private _previewGeneration = 0;
  private readonly _htmlBodies = new Map<string, string>();
  private readonly _htmlKeys = new Map<string, string>();
  private readonly _htmlPending = new Set<string>();
  private _shellViewKey = '';
  private _stopShellView?: () => void;

  private currentShellViewKey(): string {
    return `${browserViewState.get(SIDEBAR_PANEL_FIELD)}:${clampSidebarWidth(browserViewState.get(SIDEBAR_WIDTH_FIELD))}`;
  }

  private clearMediaDocuments(): void {
    this._previewGeneration++;
    for (const document of this._mediaDocuments.values()) document.dispose();
    this._mediaDocuments.clear();
    this._mdCache.clear();
    this._htmlBodies.clear();
    this._htmlKeys.clear();
    this._htmlPending.clear();
  }

  private readonly _timelineGroupOpen = new Map<string, boolean>();
  private _logTimer?: ReturnType<typeof setInterval>;
  private _logLoading = false;
  private _logText = '';
  private _logError = '';
  private _logUrl = '';
  private _logFollow = false;
  private readonly _testFilter = new DiffTestFilterController(this);
  private _diffSplit: { text: string; split: UnifiedDiffSplit } | null = null;
  private _timelines = new Map<string, LightboxEvidenceState>();

  private _timelineRequest = 0;
  private _timelineAbort?: AbortController;
  private _resumeEvidencePlayback = false;
  @state() private _videoPlayError = '';
  private _pendingSeek?: { ms: number; itemUrl?: string; pause: boolean };
  private readonly _videoItemUrls = new WeakMap<HTMLVideoElement, string>();

  connectedCallback(): void {
    super.connectedCallback();
    this._shellViewKey = this.currentShellViewKey();
    this._stopShellView = browserViewState.subscribe(() => {
      const key = this.currentShellViewKey();
      if (key === this._shellViewKey) return;
      this._shellViewKey = key;
      this.requestUpdate();
    });
    window.addEventListener('keydown', this._onKeyDown);
    document.addEventListener('fullscreenchange', this._onFullscreenChange);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._stopShellView?.();
    this._stopShellView = undefined;
    window.removeEventListener('keydown', this._onKeyDown);
    document.removeEventListener('fullscreenchange', this._onFullscreenChange);
    if (this._logTimer) clearInterval(this._logTimer);
    this.clearMediaDocuments();
    this._timelines.clear();
    this._timelineAbort?.abort();
    this._timelineRequest++;
  }

  willUpdate(changed: Map<string, unknown>): void {
    super.willUpdate(changed);
    // An explicit open shows the file it was opened on: a kind filter left from
    // the last visit, or one that hides a file the host just selected (a link
    // followed while open), would otherwise snap to another item. Browsing within
    // the filter keeps it.
    if (changed.has('open') && this.open) {
      this._kindFilter = 'all';
    } else if (
      (changed.has('selectedIndex') || changed.has('items')) &&
      !this._visibleIndices().includes(this.selectedIndex)
    ) {
      this._kindFilter = 'all';
    }
  }

  updated(changed: Map<string, unknown>): void {
    const logItem =
      this.open && this.mode === 'single' ? this.items[this.selectedIndex] : undefined;
    const logUrl = logItem && mediaLightboxFileType(logItem) === 'log' ? logItem.url : '';
    if (logUrl !== this._logUrl) {
      if (this._logTimer) clearInterval(this._logTimer);
      this._logTimer = undefined;
      this._logUrl = logUrl;
      this._logText = '';
      this._logError = '';
      this._logFollow = false;
      if (logUrl) void this._refreshLog(logUrl);
    }

    if (
      this._pendingSeek?.itemUrl &&
      (changed.has('items') || changed.has('selectedIndex')) &&
      this.items[this.selectedIndex]?.url !== this._pendingSeek.itemUrl
    )
      this._pendingSeek = undefined;
    if (changed.has('open')) {
      if (!this.open) this._pendingSeek = undefined;
      if (!this.open) this.clearMediaDocuments();
      this._timelineAbort?.abort();
      this._timelineRequest++;
      this._videoPlayError = '';
      if (this.open) this._timelines.clear();
    }
    if (
      changed.has('selectedIndex') ||
      changed.has('open') ||
      changed.has('pairIndex') ||
      changed.has('mode')
    ) {
      this._resetView();
      this._divider = 50;
      this._blinkSide = 'before';
      this._appliedVideoMarker = '';
    }
    if (
      this.open &&
      ['open', 'items', 'pairs', 'selectedIndex', 'pairIndex', 'mode', '_kindFilter'].some((key) =>
        changed.has(key),
      )
    )
      void this._loadActiveVideoTimeline();
    if (changed.has('open') && this.open && !this.embedded) {
      if (this.items[this.selectedIndex]?.fullscreen) this._maximized = true;
      this.updateComplete.then(() => {
        this.renderRoot.querySelector<HTMLElement>('.ml-modal')?.focus();
      });
    }
    if (
      (changed.has('pairIndex') || changed.has('mode') || changed.has('open')) &&
      this.mode === 'compare'
    ) {
      this.updateComplete.then(() => this._wireVideoSync());
    }
  }

  private _resetView() {
    this._zoom = 1;
    this._panX = 0;
    this._panY = 0;
    this._panning = false;
  }

  private _close() {
    this._maximized = false;
    this._timelineGroupOpen.clear();
    this.dispatchEvent(new CustomEvent('lightbox-close'));
  }

  private _renderMaximizeControl() {
    return html`<button
      class="ml-btn"
      data-testid="artifact-maximize"
      aria-pressed=${this._maximized}
      title="Use the full application window"
      @click=${() => {
        this._maximized = !this._maximized;
      }}
    >
      ${this._maximized ? 'Restore' : 'Maximize'}
    </button>`;
  }

  private _visibleIndices(): number[] {
    if (this._kindFilter === 'all') return this.items.map((_, i) => i);
    const want = this._kindFilter;
    return this.items
      .map((item, i) => ({ i, kind: artifactKind(item.path, item.purpose, item.evidenceModel) }))
      .filter(({ kind }) => kind === want)
      .map(({ i }) => i);
  }

  private _setKindFilter(next: ArtifactKind | 'all') {
    if (this._kindFilter === next) return;
    this._kindFilter = next;
    // Snap selection to first matching item; parent owns selectedIndex so dispatch.
    const visible = this._visibleIndices();
    if (visible.length === 0) return;
    if (!visible.includes(this.selectedIndex)) {
      this.dispatchEvent(new CustomEvent('lightbox-navigate', { detail: { index: visible[0] } }));
    }
  }

  private _navigate(dir: -1 | 1) {
    if (this.mode === 'compare') {
      if (this.pairs.length <= 1) return;
      const next = (this.pairIndex + dir + this.pairs.length) % this.pairs.length;
      this.dispatchEvent(new CustomEvent('lightbox-pair-navigate', { detail: { index: next } }));
      this.pairIndex = next;
      return;
    }
    const visible = this._visibleIndices();
    if (visible.length <= 1) return;
    const here = Math.max(0, visible.indexOf(this.selectedIndex));
    const nextPos = (here + dir + visible.length) % visible.length;
    const next = visible[nextPos];
    this.dispatchEvent(new CustomEvent('lightbox-navigate', { detail: { index: next } }));
  }

  private _replaceGallery(items: LightboxItem[], index: number): void {
    this.items = items;
    this.selectedIndex = index;
    this.dispatchEvent(
      new CustomEvent<LightboxSelection>('lightbox-items-change', { detail: { items, index } }),
    );
  }

  private _toggleMode() {
    if (this.pairs.length === 0) return;
    this.mode = this.mode === 'single' ? 'compare' : 'single';
    this.dispatchEvent(new CustomEvent('lightbox-mode-change', { detail: { mode: this.mode } }));
  }

  private _clearScope(currentPath?: string) {
    this.dispatchEvent(
      new CustomEvent('lightbox-clear-scope', {
        detail: { path: currentPath ?? null },
      }),
    );
  }

  private _onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !this.open || (this.embedded && !this.ownsKeys && !this._fullscreen))
      return;
    if (
      e
        .composedPath()
        .some(
          (target) =>
            target instanceof HTMLTextAreaElement ||
            (target instanceof HTMLElement && target.isContentEditable) ||
            (target instanceof HTMLInputElement && target.type !== 'range'),
        )
    )
      return;
    if (e.key === 'Escape') {
      e.preventDefault();
      this._close();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      this._navigate(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this._navigate(-1);
    } else if (e.key.toLowerCase() === 'f' && this.mode === 'single') {
      const item = this.items[this.selectedIndex];
      const type = item ? mediaLightboxFileType(item) : null;
      if (type !== 'image' && type !== 'video') return;
      e.preventDefault();
      this._toggleFullscreen();
    } else if ((e.key === ',' || e.key === '.') && this.mode === 'single') {
      const item = this.items[this.selectedIndex];
      if (!item || !isVideoLightboxItem(item)) return;
      e.preventDefault();
      this._stepVideo(e.key === ',' ? -1 : 1);
    } else if (e.key.toLowerCase() === 'c' && this.pairs.length > 0) {
      e.preventDefault();
      this._toggleMode();
    } else if (e.key.toLowerCase() === 'b' && this.mode === 'compare') {
      const pair = this.pairs[this.pairIndex];
      if (!pair || pair.kind !== 'image') return;
      e.preventDefault();
      this._imageCompareLayout = toggleBlinkCompareLayout(this._imageCompareLayout);
    } else if (e.key === ' ' || e.code === 'Space') {
      if (this.mode === 'compare') {
        const pair = this.pairs[this.pairIndex];
        if (pair?.kind === 'image' && this._imageCompareLayout === 'blink') {
          e.preventDefault();
          this._blinkSide = toggleBlinkCompareSide(this._blinkSide);
          return;
        }
        if (!pair || pair.kind !== 'video') return;
      } else {
        const item = this.items[this.selectedIndex];
        if (!item || !isVideoLightboxItem(item)) return;
      }
      e.preventDefault();
      this._toggleVideoPlayback();
    }
  };

  private _zoomBy(delta: number) {
    this._zoom = Math.max(1, Math.min(4, Number((this._zoom + delta).toFixed(2))));
    if (this._zoom === 1) {
      this._panX = 0;
      this._panY = 0;
    }
  }

  private _onPointerDown(e: PointerEvent) {
    this._panMoved = false;
    if (this._zoom <= 1) return;
    this._panning = true;
    this._panStartX = e.clientX - this._panX;
    this._panStartY = e.clientY - this._panY;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }

  private _onPointerMove(e: PointerEvent) {
    if (!this._panning || this._zoom <= 1) return;
    this._panMoved = true;
    this._panX = e.clientX - this._panStartX;
    this._panY = e.clientY - this._panStartY;
  }

  private _onPointerUp(e: PointerEvent) {
    this._panning = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }

  /** Zooms toward the pointer, keeping the point under it in place. */
  private _onWheelZoom(e: WheelEvent) {
    // A sideways trackpad swipe is not a zoom.
    if (e.deltaY === 0) return;
    e.preventDefault();
    const stage = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const zoom = Math.max(1, Math.min(4, this._zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    if (zoom === 1) {
      this._resetView();
      return;
    }
    const x = e.clientX - (stage.left + stage.width / 2);
    const y = e.clientY - (stage.top + stage.height / 2);
    this._panX = x - (zoom * (x - this._panX)) / this._zoom;
    this._panY = y - (zoom * (y - this._panY)) / this._zoom;
    this._zoom = Number(zoom.toFixed(2));
  }

  private _onFullscreenChange = () => {
    // The document only sees the outermost host; the shadow root knows its own element.
    this._fullscreen = Boolean(this.shadowRoot?.fullscreenElement);
  };

  private _toggleFullscreen() {
    if (this._fullscreen) {
      void document.exitFullscreen();
      return;
    }
    const modal = this.renderRoot.querySelector<HTMLElement>('.ml-modal');
    if (modal) void modal.requestFullscreen();
  }

  /** Zoom, pan reset and fullscreen for a screenshot or a video. */
  private _renderZoomToolbar() {
    return html`<div class="ml-toolbar">
      <button class="ml-btn" @click=${() => this._zoomBy(-0.25)} ?disabled=${this._zoom <= 1}>
        −
      </button>
      <span class="ml-count">${Math.round(this._zoom * 100)}%</span>
      <button class="ml-btn" @click=${() => this._zoomBy(0.25)} ?disabled=${this._zoom >= 4}>
        +
      </button>
      <button
        class="ml-btn"
        @click=${() => this._resetView()}
        ?disabled=${this._zoom === 1 && this._panX === 0 && this._panY === 0}
      >
        Reset
      </button>
      <button
        class="ml-btn"
        data-testid="media-fullscreen"
        title="Fullscreen (f)"
        @click=${() => this._toggleFullscreen()}
      >
        ${this._fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
      </button>
    </div>`;
  }

  private _onDividerDown(e: PointerEvent) {
    this._draggingDivider = true;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this._moveDivider(e);
  }

  private _onDividerMove(e: PointerEvent) {
    if (!this._draggingDivider) return;
    this._moveDivider(e);
  }

  private _onDividerUp(e: PointerEvent) {
    this._draggingDivider = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }

  private _moveDivider(e: PointerEvent) {
    const stage = this.renderRoot.querySelector<HTMLElement>('.ml-cmp-stage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    this._divider = Math.max(0, Math.min(100, pct));
  }

  private _markBroken(idx: number) {
    const next = new Set(this._broken);
    next.add(idx);
    this._broken = next;
  }

  private _markVideoBroken(index: number, url: string) {
    this._markBroken(index);
    this._reportVideoFailure(url);
  }

  private _reportVideoFailure(url: string, retriable = false) {
    if (!retriable && this._pendingSeek?.itemUrl === url) this._pendingSeek = undefined;
    this.dispatchEvent(new CustomEvent('lightbox-video-error', { detail: { url, retriable } }));
  }

  private _wireVideoSync() {
    const a = this.renderRoot.querySelector<HTMLVideoElement>('.ml-cmp-video.a');
    const b = this.renderRoot.querySelector<HTMLVideoElement>('.ml-cmp-video.b');
    if (!a || !b) return;

    // Idempotent: overwrite handlers each time
    const run = (fn: () => void) => {
      if (this._videoSyncing) return;
      this._videoSyncing = true;
      try {
        fn();
      } finally {
        this._videoSyncing = false;
      }
    };

    a.onplay = () =>
      run(() => {
        if (b.paused) void b.play();
      });
    a.onpause = () =>
      run(() => {
        if (!b.paused) b.pause();
      });
    a.onseeked = () =>
      run(() => {
        if (Math.abs(b.currentTime - a.currentTime) > 0.1) b.currentTime = a.currentTime;
      });
    a.ontimeupdate = () =>
      run(() => {
        if (Math.abs(b.currentTime - a.currentTime) > 0.25) b.currentTime = a.currentTime;
      });

    b.onplay = () =>
      run(() => {
        if (a.paused) void a.play();
      });
    b.onpause = () =>
      run(() => {
        if (!a.paused) a.pause();
      });
    b.onseeked = () =>
      run(() => {
        if (Math.abs(a.currentTime - b.currentTime) > 0.1) a.currentTime = b.currentTime;
      });
    b.ontimeupdate = () =>
      run(() => {
        if (Math.abs(a.currentTime - b.currentTime) > 0.25) a.currentTime = b.currentTime;
      });
  }

  private _primaryVideo(): HTMLVideoElement | null {
    return this.renderRoot.querySelector<HTMLVideoElement>(
      this.mode === 'compare' ? '.ml-cmp-video.a' : '.ml-video',
    );
  }

  private _secondaryVideo(): HTMLVideoElement | null {
    return this.mode === 'compare'
      ? this.renderRoot.querySelector<HTMLVideoElement>('.ml-cmp-video.b')
      : null;
  }

  private _videoSet(): HTMLVideoElement[] {
    return [this._primaryVideo(), this._secondaryVideo()].filter(
      (video): video is HTMLVideoElement => Boolean(video),
    );
  }

  /** Where the shown recording is, or null when no video is shown. */
  currentTimeMs(): number | null {
    const video = this._primaryVideo();
    return video ? video.currentTime * 1000 : null;
  }

  videoDurationMs(itemUrl?: string): number | undefined {
    const video = this._primaryVideo();
    if (
      !video ||
      (itemUrl && this._videoItemUrls.get(video) !== itemUrl) ||
      !Number.isFinite(video.duration)
    )
      return undefined;
    return video.duration * 1000;
  }

  /**
   * Seeks every synced video; before the media loads, the seek waits for it.
   */
  seekToMs(ms: number, itemUrl?: string, pause = false): void {
    this._pendingSeek = { ms, itemUrl, pause };
    const video = this._primaryVideo();
    if (video) this._syncVideoState(video);
  }

  cancelPendingSeek(): void {
    this._pendingSeek = undefined;
  }

  private _applyPendingSeek(video: HTMLVideoElement): void {
    const pending = this._pendingSeek;
    if (!pending || video.readyState < 1) return;
    if (pending.itemUrl && this._videoItemUrls.get(video) !== pending.itemUrl) return;
    this._pendingSeek = undefined;
    const duration = pending.itemUrl && Number.isFinite(video.duration) ? video.duration : Infinity;
    const seek = restoreRecordingTimeMs(pending.ms, duration * 1000);
    if (seek === null) {
      this.dispatchEvent(new CustomEvent('lightbox-seek-unavailable'));
      return;
    }
    for (const candidate of this._videoSet()) {
      if (pending.pause) candidate.pause();
      candidate.currentTime = seek / 1000;
    }
  }

  /** Where a paused video rests (a pause, a scrub, a frame step), for a host's link. */
  private _reportMoment(video: HTMLVideoElement): void {
    // A video removed from the page (closed, or swapped for a screenshot) pauses too.
    if (!video.paused || !video.isConnected) return;
    this.dispatchEvent(
      new CustomEvent('lightbox-moment', { detail: { ms: video.currentTime * 1000 } }),
    );
  }

  private _syncVideoState(video: HTMLVideoElement | null = this._primaryVideo()): void {
    if (!video || !this._videoSet().includes(video)) return;
    this._applyPendingSeek(video);
    this._videoTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    this._videoDuration = Number.isFinite(video.duration) ? video.duration : 0;
    this._videoPaused = video.paused;
    this._videoRate = video.playbackRate || 1;
    this._applyInitialVideoMarker();
    const state = this._timelineState();
    if (this.confine && state?.model && state.data) {
      const effect = state.model.playbackAt(
        state.data.videoPath,
        video.currentTime * 1000,
        video.duration * 1000,
      );
      this._applyEvidencePlayback(effect, video);
    }
  }

  private _applyEvidencePlayback(
    effect: EvidenceReviewPlaybackEffect,
    video: HTMLVideoElement,
  ): void {
    const state = this._timelineState();
    const item = this._activeVideoItem();
    if (
      effect.sourceChanged &&
      effect.clip &&
      state?.data &&
      state.model &&
      item &&
      effect.clip.videoPath !== state.data.videoPath &&
      this.mode === 'single'
    ) {
      if (!item.resolveArtifactUrl)
        throw new Error('Recording source has no artifact URL resolver.');
      this._resumeEvidencePlayback = this._resumeEvidencePlayback || !video.paused;
      const path = state.model.artifactPath(effect.clip.videoPath);
      let index = this.items.findIndex((candidate) => candidate.path === path);
      const next: LightboxItem = {
        ...item,
        path,
        url: item.resolveArtifactUrl(path),
        caption: effect.clip.caption,
        sha256: effect.clip.videoDigest.replace(/^sha256:/u, ''),
        evidenceModel: state.model,
        initialTraceIndex: undefined,
        initialTracePhase: undefined,
      };
      const items =
        index < 0
          ? [...this.items, next]
          : this.items.map((candidate, i) => (i === index ? next : candidate));
      if (index < 0) index = items.length - 1;
      this._replaceGallery(items, index);
      this._appliedVideoMarker = '';
      this.requestUpdate();
      return;
    }
    if (effect.pause) for (const candidate of this._videoSet()) candidate.pause();
    if (effect.seekMs !== null && Math.abs(video.currentTime * 1000 - effect.seekMs) > 1)
      for (const candidate of this._videoSet()) candidate.currentTime = effect.seekMs / 1000;
  }

  private _finishEvidencePlayback(video: HTMLVideoElement): void {
    const state = this._timelineState();
    if (video !== this._primaryVideo()) return;
    if (!this.confine || !state?.data || !state.model || !video) return;
    const effect = state.model.playbackAt(
      state.data.videoPath,
      video.currentTime * 1000,
      video.duration * 1000,
    );
    this._resumeEvidencePlayback = effect.sourceChanged;
    this._applyEvidencePlayback(effect, video);
  }

  private _syncPrimaryVideoState(): void {
    this._syncVideoState(this._primaryVideo());
  }

  private _toggleVideoPlayback(): void {
    const video = this._primaryVideo();
    if (!video) return;
    const videos = this._videoSet();
    if (video.paused) {
      for (const candidate of videos) {
        candidate.playbackRate = this._videoRate;
        if (candidate !== video && Math.abs(candidate.currentTime - video.currentTime) > 0.1) {
          candidate.currentTime = video.currentTime;
        }
      }
      for (const candidate of videos) {
        void candidate.play();
      }
    } else {
      for (const candidate of videos) candidate.pause();
    }
    this._syncVideoState(video);
  }

  private _pauseVideoPlayback(): void {
    const video = this._primaryVideo();
    for (const candidate of this._videoSet()) candidate.pause();
    this._syncVideoState(video);
  }

  private _seekVideo(deltaSeconds: number): void {
    const video = this._primaryVideo();
    if (!video) return;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const next = Math.max(0, duration ? Math.min(duration, video.currentTime + deltaSeconds) : 0);
    this._scrubVideo(String(next));
  }

  private _activeVideoItem(): LightboxItem | undefined {
    return this.mode === 'compare'
      ? this.pairs[this.pairIndex]?.before
      : (this.items.find((item) => item.url === this._primaryVideo()?.getAttribute('src')) ??
          this.items[this.selectedIndex]);
  }

  private _timelineState() {
    const item = this._activeVideoItem();
    return item
      ? this._timelines.get(`${item.url}:${item.sha256 ?? ''}:${item.timelinePath ?? ''}`)
      : undefined;
  }

  private async _loadActiveVideoTimeline(): Promise<void> {
    const item = this._activeVideoItem();
    if (!item || !isVideoLightboxItem(item)) {
      this._timelineAbort?.abort();
      this._timelineRequest++;
      return;
    }
    const key = `${item.url}:${item.sha256 ?? ''}:${item.timelinePath ?? ''}`;
    const cached = this._timelines.get(key);
    if (cached?.sourceModel === item.evidenceModel && (cached?.data || cached?.error)) return;
    const request = ++this._timelineRequest;
    this._timelineAbort?.abort();
    const abort = new AbortController();
    this._timelineAbort = abort;
    const pending: LightboxEvidenceState = { sourceModel: item.evidenceModel };
    putCapped(this._timelines, key, pending, MD_CACHE_LIMIT);
    try {
      const model = await loadLightboxEvidence(item, async (url) => {
        const response = await gatewayHttpFetch(url, { signal: abort.signal });
        if (!response.ok)
          throw new Error(`Recording evidence could not be read (${response.status}).`);
        return response.json();
      });
      if (request !== this._timelineRequest || abort.signal.aborted) {
        if (this._timelines.get(key) === pending) this._timelines.delete(key);
        return;
      }
      const data = model.recordings.find(
        (timeline) =>
          item.path === timeline.videoPath || item.path.endsWith(`/${timeline.videoPath}`),
      );
      if (!data) throw new Error('The selected video has no retained recording timeline.');
      putCapped(
        this._timelines,
        key,
        { data, model, sourceModel: item.evidenceModel },
        MD_CACHE_LIMIT,
      );
      this._applyInitialVideoMarker();
    } catch (error) {
      if (request !== this._timelineRequest || abort.signal.aborted) {
        if (this._timelines.get(key) === pending) this._timelines.delete(key);
        return;
      }
      putCapped(
        this._timelines,
        key,
        {
          error: error instanceof Error ? error.message : String(error),
          sourceModel: item.evidenceModel,
        },
        MD_CACHE_LIMIT,
      );
    }
    this.requestUpdate();
  }

  private _stepVideo(direction: -1 | 1): void {
    const video = this._primaryVideo();
    const timing = this._timelineState()?.data;
    if (!video || !timing) return;
    const next =
      this._timelineState()?.model?.adjacentFrameMs(
        timing.videoPath,
        video.currentTime * 1000,
        direction,
      ) ?? null;
    if (next === null) return;
    this._pauseVideoPlayback();
    this._scrubVideo(String(next / 1000));
  }

  private _seekMarker(
    marker: RecipeRecordingMarker,
    phase: 'start' | 'end',
    preserveClaim = false,
  ): void {
    const timing = this._timelineState()?.data;
    const duration = this._primaryVideo()?.duration;
    if (!timing || !Number.isFinite(duration) || !duration) return;
    const model = this._timelineState()?.model;
    const seekMs =
      model?.markerSeekMs(timing.videoPath, marker.traceIndex, phase, duration * 1000) ?? null;
    if (seekMs === null) return;
    if (
      (!preserveClaim || !model?.selection?.claimId) &&
      !model?.selectOccurrence(marker.traceIndex, {
        videoPath: timing.videoPath,
        mediaDurationMs: duration * 1000,
        phase,
      })
    )
      return;
    this._appliedVideoMarker = this._evidenceCueKey();
    this._pauseVideoPlayback();
    this._scrubVideo(String(seekMs / 1000));
  }

  private _evidenceCueKey(): string {
    const clip = this._timelineState()?.model?.playback.clip;
    return `${this._activeVideoItem()?.url}:${this._timelineState()?.model?.selection?.claimId ?? ''}:${clip?.traceIndex}:${clip?.startMs}`;
  }
  private _appliedVideoMarker = '';
  private _appliedVideoModel?: EvidenceReviewModel;
  private _applyInitialVideoMarker(): void {
    // An unconfined player is driven by its host's seeks; the clip cue would override them.
    if (!this.confine) return;
    const item = this._activeVideoItem();
    const data = this._timelineState()?.data;
    const video = this._primaryVideo();
    const model = this._timelineState()?.model;
    if (model !== this._appliedVideoModel) {
      this._appliedVideoModel = model;
      this._appliedVideoMarker = '';
    }
    if (model?.selection?.clips.length && item && data && video && video.readyState >= 1) {
      const clip = model.playback.clip;
      const key = this._evidenceCueKey();
      if (key === this._appliedVideoMarker || clip?.videoPath !== data.videoPath) return;
      this._appliedVideoMarker = key;
      const selectedMoment =
        item.initialTraceIndex === clip.traceIndex && !this._resumeEvidencePlayback
          ? model.markerSeekMs(
              data.videoPath,
              clip.traceIndex,
              item.initialTracePhase ?? 'start',
              video.duration * 1000,
            )
          : null;
      video.currentTime = (selectedMoment ?? clip.startMs) / 1000;
      if (
        item.fullscreen &&
        item.initialTraceIndex !== undefined &&
        !this._resumeEvidencePlayback
      ) {
        video.pause();
      } else if (this._resumeEvidencePlayback || item.evidenceModel) {
        this._resumeEvidencePlayback = false;
        void video.play().catch((error: Error) => {
          this._videoPlayError = `Playback paused: ${error.message}`;
        });
      }
      return;
    }
    if (item?.initialTraceIndex === undefined || !data || !video || video.readyState < 1) return;
    const key = `${item.url}:${item.initialTraceIndex}:${item.initialTracePhase}`;
    if (key === this._appliedVideoMarker) return;
    const marker = data.markers.find((marker) => marker.traceIndex === item.initialTraceIndex);
    if (!marker) return;
    this._appliedVideoMarker = key;
    this._seekMarker(marker, item.initialTracePhase ?? 'end', true);
  }

  /** Playback and timeline failures still show when the host lists the steps itself. */
  private _renderVideoProblems() {
    const error = this._videoPlayError || this._timelineState()?.error;
    return error ? html`<p class="ml-count">${error}</p>` : nothing;
  }

  private _renderVideoMarkers() {
    const state = this._timelineState();
    if (this._videoPlayError) return html`<p class="ml-count">${this._videoPlayError}</p>`;
    if (!state?.data)
      return html`<p class="ml-count">${state?.error ?? 'Loading recording frame index…'}</p>`;
    const timing = state.data;
    const mediaDuration = this._primaryVideo()?.duration;
    const mediaDurationMs =
      Number.isFinite(mediaDuration) && mediaDuration && mediaDuration > 0
        ? mediaDuration * 1000
        : timing.durationMs;
    const groups = state.model?.timelineGroups(timing.videoPath, undefined, mediaDurationMs) ?? [];
    const uncertainty = timing.clock.latestZeroUnixMs - timing.clock.earliestZeroUnixMs;
    return html`<details class="ml-video-markers" data-testid="video-markers" open>
      <summary>Timeline (${groups.length} groups)</summary>
      ${groups.map((group) => {
        const expanded = this._timelineGroupOpen.get(group.id) ?? group.defaultOpen;
        return html`<details
          class="ml-marker-group ${group.failed ? 'failed' : ''}"
          ?open=${expanded}
          @toggle=${(event: Event) => {
            const element = event.currentTarget;
            if (!(element instanceof HTMLDetailsElement)) return;
            const initial = !this._timelineGroupOpen.has(group.id);
            this._timelineGroupOpen.set(group.id, element.open);
            this.requestUpdate();
            if (initial && element.open && group.firstFailureTraceIndex !== null)
              void this.updateComplete.then(() =>
                element
                  .querySelector(`[data-marker-trace-index="${group.firstFailureTraceIndex}"]`)
                  ?.scrollIntoView({ block: 'nearest' }),
              );
          }}
        >
          <summary>
            <button
              class="ml-btn"
              data-testid="video-marker-group"
              ?disabled=${group.startMs === null}
              @click=${(event: Event) => {
                event.preventDefault();
                event.stopPropagation();
                const effect = state.model?.selectTimelineGroup(
                  timing.videoPath,
                  group.id,
                  mediaDurationMs,
                );
                if (effect?.seekMs === null || effect?.seekMs === undefined) return;
                this._appliedVideoMarker = this._evidenceCueKey();
                this._pauseVideoPlayback();
                this._scrubVideo(String(effect.seekMs / 1000));
              }}
            >
              ${group.summary}
            </button>
            <small>${expanded ? 'Hide nodes' : 'Show nodes'}</small>
          </summary>
          <div class="ml-marker-list">
            ${group.markers.map(
              (marker) =>
                html`<div
                  class="ml-marker ${marker.ok ? '' : 'failed'}"
                  data-marker-trace-index=${marker.traceIndex}
                >
                  <span
                    >${marker.intent ?? marker.nodeId}<small
                      >${marker.nodeId} ·
                      ${marker.action}${marker.proves?.length
                        ? ` · ${marker.proves.join(', ')}`
                        : ''}</small
                    ></span
                  >
                  ${(['start', 'end'] as const).map((phase) => {
                    const bounds = phase === 'start' ? marker.startRangeMs : marker.endRangeMs;
                    const seekMs =
                      state.model?.markerSeekMs(
                        timing.videoPath,
                        marker.traceIndex,
                        phase,
                        mediaDurationMs,
                      ) ?? null;
                    const outside = seekMs === null;
                    const frame = outside
                      ? null
                      : (state.model?.displayedFrameRangeMs(
                          timing.videoPath,
                          seekMs,
                          mediaDurationMs,
                        ) ?? null);
                    return html`<button
                      class="ml-btn"
                      data-testid="video-marker"
                      data-trace-index=${marker.traceIndex}
                      data-phase=${phase}
                      ?disabled=${outside}
                      title=${outside
                        ? 'Outside recorded footage'
                        : `Action clock window ${bounds[0].toFixed(1)}–${bounds[1].toFixed(1)} ms. The displayed frame may precede the action result.`}
                      @click=${() => this._seekMarker(marker, phase)}
                    >
                      ${phase}
                      ${outside ? 'unrecorded' : formatEvidenceReviewVideoTime(seekMs / 1000)}
                      ${frame
                        ? html`<small
                            >frame held
                            ${formatEvidenceReviewVideoTime(
                              frame[0] / 1000,
                            )}–${formatEvidenceReviewVideoTime(frame[1] / 1000)}</small
                          >`
                        : nothing}
                    </button>`;
                  })}
                </div>`,
            )}
          </div>
        </details>`;
      })}
      <details class="ml-timing-info">
        <summary>Timing details</summary>
        <p class="ml-count">
          ${timing.framesMs.length} decoded frames · clock calibration window
          ${Math.ceil(uncertainty)} ms. Frame hold intervals describe visual sampling, separately
          from clock precision.
        </p>
      </details>
    </details>`;
  }

  private _scrubVideo(value: string): void {
    const video = this._primaryVideo();
    if (!video) return;
    let next = Number(value);
    if (!Number.isFinite(next)) return;
    const model = this._timelineState()?.model;
    if (model !== this._appliedVideoModel) {
      this._appliedVideoModel = model;
      this._appliedVideoMarker = '';
    }
    if (this.confine && model?.selection?.clips.length) {
      const effect = model.seekClip(next * 1000);
      if (effect.seekMs !== null) next = effect.seekMs / 1000;
    }
    for (const candidate of this._videoSet()) {
      candidate.currentTime = next;
    }
    this._syncVideoState(video);
  }

  private _setVideoRate(rate: number): void {
    this._videoRate = rate;
    for (const candidate of this._videoSet()) {
      candidate.playbackRate = rate;
    }
  }

  private _renderVideoControls(compare = false) {
    const duration = this._videoDuration || 0;
    const time = duration ? Math.min(this._videoTime, duration) : this._videoTime;
    const RATES = [0.25, 0.5, 1, 2];
    const timeline = this._timelineState();
    const hasFrameIndex = Boolean(timeline?.data);
    const bands =
      duration > 0 && timeline?.data
        ? (timeline.model?.selection?.clips ?? []).filter(
            (clip) => clip.videoPath === timeline.data?.videoPath,
          )
        : [];
    return html`
      <div class="ml-video-controls" data-testid="media-lightbox-video-controls">
        <div class="ml-video-control-row">
          <button class="ml-btn" @click=${() => this._toggleVideoPlayback()}>
            ${this._videoPaused ? 'Play' : 'Pause'}
          </button>
          <button class="ml-btn" @click=${() => this._seekVideo(-1)}>−1s</button>
          <button class="ml-btn" @click=${() => this._seekVideo(-0.1)}>−0.1s</button>
          <button
            class="ml-btn"
            title="Step to the adjacent measured frame"
            ?disabled=${!hasFrameIndex}
            data-testid="video-previous-frame"
            @click=${() => this._stepVideo(-1)}
          >
            Previous frame
          </button>
          <button
            class="ml-btn"
            title="Step to the adjacent measured frame"
            ?disabled=${!hasFrameIndex}
            data-testid="video-next-frame"
            @click=${() => this._stepVideo(1)}
          >
            Next frame
          </button>
          <button class="ml-btn" @click=${() => this._seekVideo(0.1)}>+0.1s</button>
          <button class="ml-btn" @click=${() => this._seekVideo(1)}>+1s</button>
          ${RATES.map(
            (rate) => html`
              <button
                class="ml-btn ${this._videoRate === rate ? 'active' : ''}"
                data-testid=${`video-rate-${rate}`}
                @click=${() => this._setVideoRate(rate)}
              >
                ${rate}×
              </button>
            `,
          )}
          ${compare ? nothing : this._renderZoomToolbar()}
        </div>
        <div class="ml-video-scrub-row">
          <span class="ml-count">${compare ? 'Synced' : 'Video'} · Space play/pause</span>
          <div class="ml-scrub-track">
            ${bands.map(
              (clip) =>
                html`<span
                  class="ml-scrub-band"
                  data-testid="video-clip-band"
                  title=${clip.caption}
                  style=${`left:${(clip.startMs / 1000 / duration) * 100}%;width:${Math.max(((clip.endMs - clip.startMs) / 1000 / duration) * 100, 0.5)}%`}
                ></span>`,
            )}
            <input
              class="ml-video-scrub"
              type="range"
              min="0"
              max=${duration || 0}
              step="0.01"
              .value=${String(time)}
              ?disabled=${duration <= 0}
              @input=${(event: Event) => this._scrubVideo((event.target as HTMLInputElement).value)}
              aria-label="Video timeline"
            />
          </div>
          <span class="ml-count">
            ${formatEvidenceReviewVideoTime(time)} / ${formatEvidenceReviewVideoTime(duration)}
          </span>
        </div>
        ${this.hideTimeline ? this._renderVideoProblems() : this._renderVideoMarkers()}
      </div>
    `;
  }

  override render() {
    if (!this.open) return nothing;
    const hasPairs = this.pairs.length > 0;
    const compare = this.mode === 'compare' && hasPairs;

    if (compare) return this._renderCompare();

    if (this.items.length === 0) return nothing;
    const visible = this._visibleIndices();
    // Snap to a visible item if current selection is filtered out and at least one match exists.
    const selectedIdx =
      visible.includes(this.selectedIndex) || visible.length === 0
        ? this.selectedIndex
        : visible[0];
    const item = this.items[selectedIdx];
    if (!item) return nothing;
    const hasMultiple = this.items.length > 1 && !this.embedded;
    const broken = this._broken.has(selectedIdx);
    const FILTER_CHIPS: { label: string; value: ArtifactKind | 'all' }[] = [
      { label: 'All', value: 'all' },
      { label: 'Before', value: 'before' },
      { label: 'After', value: 'after' },
      { label: 'Setup', value: 'setup' },
    ];
    const showFilter = this.items.length > 4 && !this.embedded;
    const scoped = Boolean(this.scopeLabel);
    const totalItems = this.totalItems || this.items.length;
    const fileType = mediaLightboxFileType(item);

    return html`
      <div
        class=${this.embedded
          ? 'ml-embedded'
          : `ml-backdrop ${this._maximized || this._fullscreen ? 'maximized' : ''}`}
        @click=${() => !this.embedded && this._close()}
      >
        <div class="ml-modal" tabindex="0" @click=${(e: Event) => e.stopPropagation()}>
          <div class="ml-header">
            <div>
              <div class="ml-purpose-row">
                <span class=${`ml-file-type ${fileType}`}
                  >${mediaLightboxFileTypeBadge(fileType)}</span
                >
                <span class="ml-purpose">${item.purpose}</span>
              </div>
              <div class="ml-path">${item.path}</div>
              ${item.provenance
                ? html`<div class="ml-provenance">${item.provenance}</div>`
                : nothing}
              ${item.evidenceModel?.selection?.caption || item.caption
                ? html`<div class="ml-caption">
                    ${item.evidenceModel?.selection?.caption ?? item.caption}
                  </div>`
                : nothing}
              ${scoped
                ? html`
                    <div class="ml-scope">
                      <span
                        >${this.scopeLabel}:
                        ${this.items.length}${totalItems > this.items.length
                          ? ` of ${totalItems}`
                          : ''}
                        artifact${this.items.length === 1 ? '' : 's'}</span
                      >
                      ${totalItems > this.items.length
                        ? html`<button
                            class="ml-scope-clear"
                            @click=${() => this._clearScope(item.path)}
                          >
                            Show all
                          </button>`
                        : nothing}
                    </div>
                  `
                : nothing}
              ${hasMultiple
                ? html`<div class="ml-count">
                    ${this._kindFilter === 'all'
                      ? `${selectedIdx + 1} / ${this.items.length}`
                      : `${visible.indexOf(selectedIdx) + 1} / ${visible.length} (${this._kindFilter}) · ${this.items.length} total`}
                    · ← → to navigate
                  </div>`
                : nothing}
              ${showFilter
                ? html`
                    <div class="ml-kind-filter">
                      ${FILTER_CHIPS.map(
                        (c) => html`
                          <button
                            class="ml-kind-chip ${this._kindFilter === c.value ? 'active' : ''}"
                            title=${c.value === 'before'
                              ? 'Baseline captures from main'
                              : c.value === 'after'
                                ? 'Captures from the fix branch'
                                : c.value === 'setup'
                                  ? 'Orientation/setup shots'
                                  : 'Show all evidence'}
                            @click=${() => this._setKindFilter(c.value)}
                          >
                            ${c.label}
                          </button>
                        `,
                      )}
                    </div>
                  `
                : nothing}
            </div>
            <div class="ml-actions">
              ${hasPairs
                ? html`<button
                    class="ml-btn"
                    @click=${() => this._toggleMode()}
                    title="Toggle compare mode (c)"
                  >
                    Compare (${this.pairs.length})
                  </button>`
                : nothing}
              ${hasMultiple
                ? html`
                    <button class="ml-btn" @click=${() => this._navigate(-1)}>Prev</button>
                    <button class="ml-btn" @click=${() => this._navigate(1)}>Next</button>
                  `
                : nothing}
              ${this.embedded
                ? this.expandLabel
                  ? html`<button
                      class="ml-btn"
                      @click=${() => {
                        // The host's viewer opens under a fullscreen player otherwise.
                        if (this._fullscreen) void document.exitFullscreen();
                        this.dispatchEvent(new CustomEvent('lightbox-expand'));
                      }}
                    >
                      ${this.expandLabel}
                    </button>`
                  : nothing
                : html`${this.reviewable
                      ? html`<button
                          class="ml-btn"
                          data-testid="media-full-review"
                          @click=${() => this.dispatchEvent(new CustomEvent('lightbox-review'))}
                        >
                          Full review
                        </button>`
                      : nothing}${this._renderMaximizeControl()}
                    <button class="ml-btn" @click=${() => this._close()}>Close</button>`}
            </div>
          </div>
          <div class="ml-body ${fileType === 'log' ? 'ml-log-body' : ''}">
            ${broken
              ? html`<div class="ml-fallback ml-broken">This media could not be loaded.</div>`
              : fileType === 'image'
                ? html` <div class="ml-image-shell">
                    ${this._renderZoomToolbar()}
                    <div class="ml-stage" @wheel=${(e: WheelEvent) => this._onWheelZoom(e)}>
                      <img
                        class="ml-expanded"
                        src=${gatewayMediaSrc(item.url)}
                        alt=${item.path}
                        @error=${() => this._markBroken(selectedIdx)}
                        style=${`transform: translate(${this._panX}px, ${this._panY}px) scale(${this._zoom}); cursor: ${this._zoom > 1 ? 'grab' : 'zoom-in'};`}
                        @pointerdown=${(e: PointerEvent) => this._onPointerDown(e)}
                        @pointermove=${(e: PointerEvent) => this._onPointerMove(e)}
                        @pointerup=${(e: PointerEvent) => this._onPointerUp(e)}
                        @pointercancel=${(e: PointerEvent) => this._onPointerUp(e)}
                      />
                    </div>
                  </div>`
                : fileType === 'video'
                  ? html`
                      <div class="ml-video-shell">
                        <div
                          class="ml-stage ml-video-stage"
                          @wheel=${(e: WheelEvent) => this._onWheelZoom(e)}
                        >
                          ${keyed(
                            item.url,
                            html`<video
                              class="ml-expanded ml-video"
                              ${ref((element) => {
                                if (element instanceof HTMLVideoElement)
                                  this._videoItemUrls.set(element, item.url);
                              })}
                              src=${gatewayVideoSrc(item.url, () =>
                                this._reportVideoFailure(item.url, true),
                              )}
                              ?autoplay=${this.autoplay}
                              preload="metadata"
                              style=${`transform: translate(${this._panX}px, ${this._panY}px) scale(${this._zoom}); cursor: ${this._zoom > 1 ? 'grab' : 'pointer'};`}
                              @pointerdown=${(e: PointerEvent) => this._onPointerDown(e)}
                              @pointermove=${(e: PointerEvent) => this._onPointerMove(e)}
                              @pointerup=${(e: PointerEvent) => this._onPointerUp(e)}
                              @pointercancel=${(e: PointerEvent) => this._onPointerUp(e)}
                              @click=${() => {
                                if (this._panMoved) this._panMoved = false;
                                else this._toggleVideoPlayback();
                              }}
                              @loadedmetadata=${(event: Event) => {
                                this._syncVideoState(event.currentTarget as HTMLVideoElement);
                                this.dispatchEvent(new CustomEvent('lightbox-video-metadata'));
                              }}
                              @timeupdate=${(event: Event) =>
                                this._syncVideoState(event.currentTarget as HTMLVideoElement)}
                              @play=${(event: Event) =>
                                this._syncVideoState(event.currentTarget as HTMLVideoElement)}
                              @pause=${(event: Event) => {
                                this._syncVideoState(event.currentTarget as HTMLVideoElement);
                                this._reportMoment(event.currentTarget as HTMLVideoElement);
                              }}
                              @ratechange=${(event: Event) =>
                                this._syncVideoState(event.currentTarget as HTMLVideoElement)}
                              @seeked=${(event: Event) => {
                                this._syncVideoState(event.currentTarget as HTMLVideoElement);
                                this._reportMoment(event.currentTarget as HTMLVideoElement);
                              }}
                              @ended=${(event: Event) =>
                                this._finishEvidencePlayback(
                                  event.currentTarget as HTMLVideoElement,
                                )}
                              @error=${() => this._markVideoBroken(selectedIdx, item.url)}
                            ></video>`,
                          )}
                        </div>
                        ${this._renderVideoControls(false)}
                      </div>
                    `
                  : fileType === 'log'
                    ? this._renderLogItem(item)
                    : fileType === 'html'
                      ? this._renderHtmlItem(item)
                      : fileType === 'markdown'
                        ? this._renderMarkdownItem(item)
                        : fileType === 'json'
                          ? this._renderJsonItem(item)
                          : fileType === 'diff'
                            ? this._renderDiffItem(item)
                            : html` <div class="ml-fallback">
                                <div>No inline preview for this artifact type.</div>
                                <div class="ml-fallback-meta">${item.path} · ${item.purpose}</div>
                                <a
                                  class="ml-btn"
                                  href=${gatewayMediaSrc(item.url)}
                                  target="_blank"
                                  rel="noopener"
                                  >Open raw</a
                                >
                              </div>`}
          </div>
          ${hasMultiple
            ? html`
                <div class="ml-filmstrip">
                  ${visible.map((i) => {
                    const candidate = this.items[i];
                    return html`
                      <button
                        class="ml-film-item ${i === selectedIdx ? 'selected' : ''}"
                        @click=${() =>
                          this.dispatchEvent(
                            new CustomEvent('lightbox-navigate', { detail: { index: i } }),
                          )}
                        title=${candidate.path}
                      >
                        ${mediaLightboxFileType(candidate) === 'image'
                          ? html`<div class="ml-film-thumb-wrap">
                              <img
                                class="ml-film-thumb"
                                src=${gatewayMediaSrc(candidate.url)}
                                alt=${candidate.path}
                                loading="lazy"
                              /><span class="ml-film-type">IMAGE</span>
                            </div>`
                          : mediaLightboxFileType(candidate) === 'video'
                            ? html`<div class="ml-film-thumb-wrap">
                                <video
                                  class="ml-film-thumb"
                                  src=${gatewayVideoSrc(candidate.url)}
                                  muted
                                  preload="metadata"
                                ></video
                                ><span class="ml-film-type">VIDEO</span>
                              </div>`
                            : mediaLightboxFileType(candidate) === 'markdown'
                              ? html`<div class="ml-film-thumb-wrap">
                                  <div class="ml-film-thumb ml-film-md">
                                    MD<br /><span
                                      >${(candidate.path.split('/').pop() ?? '').replace(
                                        /\.[^.]+$/,
                                        '',
                                      )}</span
                                    >
                                  </div>
                                  <span class="ml-film-type">MD</span>
                                </div>`
                              : mediaLightboxFileType(candidate) === 'json'
                                ? html`<div class="ml-film-thumb-wrap">
                                    <div class="ml-film-thumb ml-film-md">
                                      JSON<br /><span
                                        >${(candidate.path.split('/').pop() ?? '').replace(
                                          /\.[^.]+$/,
                                          '',
                                        )}</span
                                      >
                                    </div>
                                    <span class="ml-film-type">JSON</span>
                                  </div>`
                                : html`<div class="ml-film-thumb-wrap">
                                    <div class="ml-film-thumb ml-film-fallback">
                                      ${candidate.purpose}
                                    </div>
                                    <span class="ml-film-type"
                                      >${mediaLightboxFileTypeBadge(
                                        mediaLightboxFileType(candidate),
                                      )}</span
                                    >
                                  </div>`}
                        <span class="ml-film-idx">${i + 1}</span>
                      </button>
                    `;
                  })}
                </div>
              `
            : nothing}
        </div>
      </div>
    `;
  }

  private _renderCompare() {
    const pair = this.pairs[this.pairIndex];
    if (!pair) return nothing;
    const hasMultiple = this.pairs.length > 1;
    const scoped = Boolean(this.scopeLabel);
    const totalItems = this.totalItems || this.items.length;
    return html`
      <div
        class=${`ml-backdrop ${this._maximized ? 'maximized' : ''}`}
        @click=${() => this._close()}
      >
        <div class="ml-modal" tabindex="0" @click=${(e: Event) => e.stopPropagation()}>
          <div class="ml-header">
            <div>
              <div class="ml-purpose">COMPARE · ${pair.kind.toUpperCase()}</div>
              <div class="ml-path">${pair.stem}</div>
              <div class="ml-caption">before: ${pair.before.path} · after: ${pair.after.path}</div>
              ${scoped
                ? html`
                    <div class="ml-scope">
                      <span
                        >${this.scopeLabel}:
                        ${this.items.length}${totalItems > this.items.length
                          ? ` of ${totalItems}`
                          : ''}
                        artifact${this.items.length === 1 ? '' : 's'}</span
                      >
                      ${totalItems > this.items.length
                        ? html`<button
                            class="ml-scope-clear"
                            @click=${() => this._clearScope(pair.before.path)}
                          >
                            Show all
                          </button>`
                        : nothing}
                    </div>
                  `
                : nothing}
              ${pair.before.provenance || pair.after.provenance
                ? html`
                    <div class="ml-provenance">
                      ${pair.before.provenance
                        ? html`<span>before · ${pair.before.provenance}</span>`
                        : nothing}
                      ${pair.before.provenance && pair.after.provenance
                        ? html`<span class="ml-provenance-sep"> | </span>`
                        : nothing}
                      ${pair.after.provenance
                        ? html`<span>after · ${pair.after.provenance}</span>`
                        : nothing}
                    </div>
                  `
                : nothing}
              ${hasMultiple
                ? html`<div class="ml-count">
                    ${this.pairIndex + 1} / ${this.pairs.length} pairs · ← → navigate ·
                    ${pair.kind === 'image' ? 'b blink · ' : ''}c to exit
                  </div>`
                : html`<div class="ml-count">
                    ${pair.kind === 'image' ? 'b blink · ' : ''}c to exit compare
                  </div>`}
            </div>
            <div class="ml-actions">
              <button
                class="ml-btn"
                @click=${() => this._toggleMode()}
                title="Back to single view (c)"
              >
                Single
              </button>
              ${hasMultiple
                ? html`
                    <button class="ml-btn" @click=${() => this._navigate(-1)}>Prev</button>
                    <button class="ml-btn" @click=${() => this._navigate(1)}>Next</button>
                  `
                : nothing}
              ${this._renderMaximizeControl()}
              <button class="ml-btn" @click=${() => this._close()}>Close</button>
            </div>
          </div>
          <div class="ml-body ml-cmp-body">
            ${pair.kind === 'image' ? this._renderImagePair(pair) : this._renderVideoPair(pair)}
          </div>
          ${hasMultiple
            ? html`
                <div class="ml-filmstrip">
                  ${this.pairs.map(
                    (p, i) => html`
                      <button
                        class="ml-film-item ml-film-pair ${i === this.pairIndex ? 'selected' : ''}"
                        @click=${() => {
                          this.pairIndex = i;
                          this.dispatchEvent(
                            new CustomEvent('lightbox-pair-navigate', { detail: { index: i } }),
                          );
                        }}
                        title=${p.stem}
                      >
                        <div class="ml-film-pair-row">
                          ${p.kind === 'image'
                            ? html`<img
                                  class="ml-film-thumb ml-film-half"
                                  src=${gatewayMediaSrc(p.before.url)}
                                  alt=${p.before.path}
                                  loading="lazy"
                                />
                                <img
                                  class="ml-film-thumb ml-film-half"
                                  src=${gatewayMediaSrc(p.after.url)}
                                  alt=${p.after.path}
                                  loading="lazy"
                                />`
                            : html`<video
                                  class="ml-film-thumb ml-film-half"
                                  src=${gatewayVideoSrc(p.before.url)}
                                  muted
                                  preload="metadata"
                                ></video>
                                <video
                                  class="ml-film-thumb ml-film-half"
                                  src=${gatewayVideoSrc(p.after.url)}
                                  muted
                                  preload="metadata"
                                ></video>`}
                        </div>
                        <span class="ml-film-idx">${p.stem.slice(0, 18)}</span>
                      </button>
                    `,
                  )}
                </div>
              `
            : nothing}
        </div>
      </div>
    `;
  }

  private _ensureTextPreview(
    url: string,
    kind: MediaLightboxTextPreviewKind,
    cacheKey = url,
  ): void {
    const cached = this._mdCache.get(cacheKey);
    const refreshHtml =
      kind === 'html' &&
      cached?.status === 'ok' &&
      this._htmlKeys.get(cacheKey) !== this._shellViewKey;
    if (cached && !refreshHtml) return;
    if (kind === 'html' && this._htmlPending.has(cacheKey)) return;
    if (!cached) putCapped(this._mdCache, cacheKey, { status: 'loading' }, MD_CACHE_LIMIT);
    if (kind === 'html') this._htmlPending.add(cacheKey);
    const previewGeneration = this._previewGeneration;
    const previewItems = [...this.items];
    const document = previewItems.find((item) => item.url === url);
    const expectedDiffHash = document?.expectedDiffHash;
    const expectedDiffUntrackedFiles = document?.expectedDiffUntrackedFiles;
    const retained =
      (kind === 'html' ? this._htmlBodies.get(cacheKey) : undefined) ?? document?.verifiedText;
    (retained !== undefined
      ? Promise.resolve(retained)
      : gatewayHttpFetch(url).then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          if (expectedDiffHash) {
            const bytes = new Uint8Array(await r.arrayBuffer());
            return verifyExpectedDiffBytes(bytes, expectedDiffHash, expectedDiffUntrackedFiles);
          }
          return r.text();
        })
    )
      .then(async (text) => {
        if (previewGeneration !== this._previewGeneration) return;
        if (kind === 'html') putCapped(this._htmlBodies, cacheKey, text, MD_CACHE_LIMIT);
        const byPath = new Map(previewItems.map((item) => [item.path, item.url]));
        const content =
          kind === 'markdown'
            ? rewriteMarkdownArtifactUrls(
                text,
                buildArtifactUrlResolver(
                  byPath.keys(),
                  (file) => byPath.get(file)!,
                  document?.path,
                ),
              )
            : text;
        let media = this._mediaDocuments.get(cacheKey);
        if (kind === 'html' || kind === 'markdown') {
          if (!media && this._mediaDocuments.size >= MD_CACHE_LIMIT) {
            const oldest = this._mediaDocuments.keys().next().value;
            if (oldest !== undefined) {
              this._mediaDocuments.get(oldest)?.dispose();
              this._mediaDocuments.delete(oldest);
              this._mdCache.delete(oldest);
              this._htmlBodies.delete(oldest);
              this._htmlKeys.delete(oldest);
            }
          }
          media ??= new GatewayMediaDocument();
          this._mediaDocuments.set(cacheKey, media);
        }
        let rendered: string;
        let shellKey: string;
        do {
          shellKey = this._shellViewKey;
          rendered =
            kind === 'html'
              ? isolatedArtifactHtml(
                  content,
                  lightboxReportArtifactResolver(document, previewItems, location.href),
                )
              : formatLightboxTextPreview(kind, content);
          if (media) rendered = await media.html(rendered);
          if (previewGeneration !== this._previewGeneration) return;
        } while (kind === 'html' && shellKey !== this._shellViewKey);
        if (kind === 'html') putCapped(this._htmlKeys, cacheKey, shellKey, MD_CACHE_LIMIT);
        putCapped(
          this._mdCache,
          cacheKey,
          {
            status: 'ok',
            data: rendered,
          },
          MD_CACHE_LIMIT,
        );
        this._mdCacheVersion += 1;
      })
      .catch((err: Error) => {
        if (previewGeneration !== this._previewGeneration) return;
        this._mediaDocuments.get(cacheKey)?.dispose();
        this._mediaDocuments.delete(cacheKey);
        putCapped(this._mdCache, cacheKey, { status: 'err', error: err.message }, MD_CACHE_LIMIT);
        this._mdCacheVersion += 1;
      })
      .finally(() => {
        if (kind === 'html' && previewGeneration === this._previewGeneration) {
          this._htmlPending.delete(cacheKey);
          if (
            this._mdCache.get(cacheKey)?.status === 'ok' &&
            this._htmlKeys.get(cacheKey) !== this._shellViewKey
          )
            this.requestUpdate();
        }
      });
  }

  private _renderReportClaims(item: LightboxItem) {
    const model = item.verifiedText !== undefined ? item.evidenceModel : undefined;
    if (!model) return nothing;
    return renderAcceptancePanel(
      { schemaVersion: 1, criteria: [] },
      {
        evidenceModel: model,
        evidenceHref: (path) => item.resolveArtifactUrl?.(path) ?? '',
        openEvidence: ({ criterion, evidence, index, initialTraceIndex, initialTracePhase }) => {
          if (!item.resolveArtifactUrl) return;
          model.selectClaim(criterion.id, evidence[index]);
          this._replaceGallery(
            [
              item,
              ...evidence.map((path, itemIndex) => ({
                path,
                purpose: 'evidence',
                url: item.resolveArtifactUrl!(path),
                evidenceModel: model,
                resolveArtifactUrl: item.resolveArtifactUrl,
                ...(itemIndex === index && initialTraceIndex !== undefined
                  ? { initialTraceIndex, initialTracePhase }
                  : {}),
              })),
            ],
            index + 1,
          );
        },
      },
    );
  }

  private _renderHtmlItem(item: LightboxItem) {
    void this._mdCacheVersion;
    this._ensureTextPreview(item.url, 'html');
    const entry = this._mdCache.get(item.url);
    return html`<div class="ml-html-shell">
      ${this._renderReportClaims(item)}
      <div class="ml-toolbar">
        <span class="ml-count">${item.path}</span>
        <a class="ml-btn" href=${gatewayMediaSrc(item.url)} download=${item.path.split('/').pop()}
          >Download HTML</a
        >
      </div>
      ${entry?.status === 'ok'
        ? html`<iframe
            class="ml-html-frame"
            title=${item.path}
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerpolicy="no-referrer"
            .srcdoc=${entry.data}
          ></iframe>`
        : entry?.status === 'err'
          ? html`<div class="ml-fallback ml-broken">Failed to load: ${entry.error}</div>`
          : html`<div class="ml-fallback">Loading report…</div>`}
    </div>`;
  }

  private _renderMarkdownItem(item: LightboxItem) {
    void this._mdCacheVersion; // touch to keep render reactive to cache updates
    this._ensureTextPreview(item.url, 'markdown');
    const entry = this._mdCache.get(item.url);
    return html`
      <div class="ml-md-shell">
        ${this._renderReportClaims(item)}
        <div class="ml-toolbar ml-md-toolbar">
          <span class="ml-count">${item.path}</span>
          <a class="ml-btn" href=${gatewayMediaSrc(item.url)} target="_blank" rel="noopener"
            >Open raw</a
          >
        </div>
        <div class="ml-md-body">
          ${entry?.status === 'loading' || !entry
            ? html`<div class="ml-fallback">Loading…</div>`
            : entry.status === 'err'
              ? html`<div class="ml-fallback ml-broken">Failed to load: ${entry.error}</div>`
              : html`<div
                  class="ml-md-content"
                  @click=${(event: MouseEvent) => {
                    const anchor = (event.target as Element).closest('a');
                    if (!anchor) return;
                    const index = this.items.findIndex(
                      (candidate) => new URL(candidate.url, location.href).href === anchor.href,
                    );
                    if (index < 0) return;
                    event.preventDefault();
                    this.dispatchEvent(
                      new CustomEvent('lightbox-navigate', {
                        detail: { index },
                        bubbles: true,
                        composed: true,
                      }),
                    );
                  }}
                >
                  ${renderSafeHtml(entry.data, { allowBlobUrls: true, allowTargetAttr: true })}
                </div>`}
        </div>
      </div>
    `;
  }

  private async _refreshLog(url: string): Promise<void> {
    if (this._logLoading) return;
    this._logLoading = true;
    this.requestUpdate();
    try {
      const response = await gatewayHttpFetch(url, {
        cache: 'no-store',
        headers: { Range: 'bytes=-65536' },
      });
      // A zero-byte log has no satisfiable suffix range yet.
      if (response.status === 416 && response.headers.get('Content-Range') === 'bytes */0') {
        if (this._logUrl === url) {
          this._logText = '';
          this._logError = '';
        }
      } else {
        if (!response.ok)
          throw new Error(
            response.status === 404 ? 'File not found (HTTP 404)' : `HTTP ${response.status}`,
          );
        const text = await response.text();
        if (this._logUrl === url) {
          this._logText = text;
          this._logError = '';
        }
      }
    } catch (error) {
      if (this._logUrl === url) this._logError = (error as Error).message;
    } finally {
      this._logLoading = false;
      this.requestUpdate();
      if (this._logUrl && this._logUrl !== url) void this._refreshLog(this._logUrl);
      if (this._logFollow && this._logUrl === url) {
        await this.updateComplete;
        const body = this.renderRoot.querySelector('.ml-log-body .ml-md-body');
        if (body) body.scrollTop = body.scrollHeight;
      }
    }
  }

  private _renderLogItem(item: LightboxItem) {
    return html`<div class="ml-md-shell">
      <div class="ml-toolbar ml-md-toolbar">
        <span class="ml-count">${item.path} · latest 64 KiB</span>
        <button
          class="ml-btn"
          ?disabled=${this._logLoading}
          @click=${() => this._refreshLog(item.url)}
        >
          Refresh
        </button>
        <button
          class="ml-btn"
          data-testid="operation-log-follow"
          aria-pressed=${this._logFollow}
          @click=${() => {
            this._logFollow = !this._logFollow;
            if (this._logTimer) clearInterval(this._logTimer);
            this._logTimer = this._logFollow
              ? setInterval(() => {
                  if (this.open && this._logUrl) void this._refreshLog(this._logUrl);
                }, 2000)
              : undefined;
            this.requestUpdate();
          }}
        >
          ${this._logFollow ? 'Stop following' : 'Follow log'}
        </button>
        <a class="ml-btn" href=${gatewayMediaSrc(item.url)} target="_blank" rel="noopener"
          >Open full log</a
        >
      </div>
      <div class="ml-md-body">
        ${this._logError ? html`<p role="status">Log unavailable: ${this._logError}</p>` : nothing}
        <pre class="ml-json-content">
${this._logText || (this._logError ? '' : this._logLoading ? 'Loading…' : 'Log is empty.')}</pre
        >
      </div>
    </div>`;
  }

  private _renderJsonItem(item: LightboxItem) {
    void this._mdCacheVersion;
    this._ensureTextPreview(item.url, 'json');
    const entry = this._mdCache.get(item.url);
    return html`
      <div class="ml-md-shell">
        <div class="ml-toolbar ml-md-toolbar">
          <span class="ml-count">${item.path}</span>
          <a class="ml-btn" href=${gatewayMediaSrc(item.url)} target="_blank" rel="noopener"
            >Open raw</a
          >
        </div>
        <div class="ml-md-body">
          ${entry?.status === 'loading' || !entry
            ? html`<div class="ml-fallback">Loading…</div>`
            : entry.status === 'err'
              ? html`<div class="ml-fallback ml-broken">Failed to load: ${entry.error}</div>`
              : html`<pre class="ml-json-content">${entry.data}</pre>`}
        </div>
      </div>
    `;
  }

  private _renderDiffItem(item: LightboxItem) {
    void this._mdCacheVersion;
    const cacheKey = item.expectedDiffHash
      ? `${item.url}\0diff:${item.expectedDiffHash}`
      : item.url;
    this._ensureTextPreview(item.url, 'diff', cacheKey);
    const entry = this._mdCache.get(cacheKey);
    const text = entry?.status === 'ok' ? entry.data : '';
    if (this._diffSplit?.text !== text) {
      this._diffSplit = { text, split: splitUnifiedDiff(text) };
    }
    const { preamble, files } = this._diffSplit.split;
    const split = this._testFilter.split(files);
    return html`
      <div class="ml-diff-shell">
        <div class="ml-toolbar ml-md-toolbar">
          <span class="ml-count">${item.path}</span>
          ${this._testFilter.renderControls(split.summary)}
          ${!item.expectedDiffHash || entry?.status === 'ok'
            ? html`<a
                class="ml-btn"
                href=${gatewayMediaSrc(item.url)}
                target="_blank"
                rel="noopener"
                >Open raw</a
              >`
            : nothing}
        </div>
        <div class="ml-diff-body">
          ${entry?.status === 'loading' || !entry
            ? html`<div class="ml-fallback">Loading…</div>`
            : entry.status === 'err'
              ? html`<div class="ml-fallback ml-broken">Failed to load: ${entry.error}</div>`
              : split.hiddenCount === 0
                ? html`<diff-review .diff=${text} .filename=${item.path}></diff-review>`
                : split.visible.length > 0
                  ? html`<diff-review
                      .diff=${[
                        ...(preamble ? [preamble] : []),
                        ...split.visible.map((file) => file.diff),
                      ].join('\n')}
                      .filename=${item.path}
                    ></diff-review>`
                  : html`<div class="ml-fallback">Only test files changed (hidden)</div>`}
        </div>
      </div>
    `;
  }

  private _renderImagePair(pair: LightboxPair) {
    const isSlider = this._imageCompareLayout === 'slider';
    const isBlink = this._imageCompareLayout === 'blink';
    const isSideBySide = this._imageCompareLayout === 'side-by-side';
    const blinkBefore = this._blinkSide === 'before';
    return html`
      ${isSlider
        ? html`
            <div
              class="ml-cmp-stage"
              @pointerdown=${(e: PointerEvent) => this._onDividerDown(e)}
              @pointermove=${(e: PointerEvent) => this._onDividerMove(e)}
              @pointerup=${(e: PointerEvent) => this._onDividerUp(e)}
              @pointercancel=${(e: PointerEvent) => this._onDividerUp(e)}
            >
              <img
                class="ml-cmp-img ml-cmp-before"
                src=${gatewayMediaSrc(pair.before.url)}
                alt=${pair.before.path}
              />
              <img
                class="ml-cmp-img ml-cmp-after"
                src=${gatewayMediaSrc(pair.after.url)}
                alt=${pair.after.path}
                style=${`clip-path: inset(0 0 0 ${this._divider}%);`}
              />
              <div class="ml-cmp-divider" style=${`left: ${this._divider}%;`}>
                <div class="ml-cmp-handle">⇆</div>
              </div>
              <div class="ml-cmp-label ml-cmp-label-l">BEFORE</div>
              <div class="ml-cmp-label ml-cmp-label-r">AFTER</div>
            </div>
          `
        : isBlink
          ? html`
              <div
                class="ml-cmp-stage ml-cmp-blink-stage"
                data-testid="media-compare-blink-stage"
                role="button"
                tabindex="0"
                aria-label=${`Blink compare showing ${this._blinkSide}. Click or press Space to toggle.`}
                @click=${() => {
                  this._blinkSide = toggleBlinkCompareSide(this._blinkSide);
                }}
                @keydown=${(e: KeyboardEvent) => {
                  if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
                    e.preventDefault();
                    e.stopPropagation();
                    this._blinkSide = toggleBlinkCompareSide(this._blinkSide);
                  }
                }}
              >
                <img
                  class="ml-cmp-img ml-cmp-blink-img ${blinkBefore ? 'visible' : 'hidden'}"
                  src=${gatewayMediaSrc(pair.before.url)}
                  alt=${pair.before.path}
                />
                <img
                  class="ml-cmp-img ml-cmp-after ml-cmp-blink-img ${blinkBefore
                    ? 'hidden'
                    : 'visible'}"
                  src=${gatewayMediaSrc(pair.after.url)}
                  alt=${pair.after.path}
                />
                <div
                  class="ml-cmp-label ml-cmp-label-l ml-cmp-blink-badge ${blinkBefore
                    ? 'before'
                    : 'after'}"
                  data-testid="media-compare-blink-badge"
                >
                  ${blinkBefore ? 'BEFORE' : 'AFTER'}
                </div>
              </div>
            `
          : html`
              <div class="ml-cmp-image-grid">
                <div class="ml-cmp-image-cell">
                  <div class="ml-cmp-label ml-cmp-label-static">BEFORE</div>
                  <img
                    class="ml-cmp-img-side"
                    src=${gatewayMediaSrc(pair.before.url)}
                    alt=${pair.before.path}
                  />
                </div>
                <div class="ml-cmp-image-cell">
                  <div class="ml-cmp-label ml-cmp-label-static">AFTER</div>
                  <img
                    class="ml-cmp-img-side"
                    src=${gatewayMediaSrc(pair.after.url)}
                    alt=${pair.after.path}
                  />
                </div>
              </div>
            `}
      <div class="ml-toolbar">
        <button
          class="ml-btn ${isSlider ? 'active' : ''}"
          @click=${() => {
            this._imageCompareLayout = 'slider';
          }}
          title="Slider overlay (drag to reveal)"
        >
          Slider
        </button>
        <button
          class="ml-btn ${isBlink ? 'active' : ''}"
          data-testid="media-compare-blink-toggle"
          @click=${() => {
            this._imageCompareLayout = 'blink';
          }}
          title="Blink compare (b to toggle, Space or click to flip)"
        >
          Blink
        </button>
        <button
          class="ml-btn ${isSideBySide ? 'active' : ''}"
          @click=${() => {
            this._imageCompareLayout = 'side-by-side';
          }}
          title="Side-by-side panels"
        >
          Side-by-side
        </button>
        ${isSlider
          ? html`
              <span class="ml-count">Divider ${Math.round(this._divider)}%</span>
              <button
                class="ml-btn"
                @click=${() => {
                  this._divider = 50;
                }}
              >
                Center
              </button>
              <button
                class="ml-btn"
                @click=${() => {
                  this._divider = 0;
                }}
              >
                Full After
              </button>
              <button
                class="ml-btn"
                @click=${() => {
                  this._divider = 100;
                }}
              >
                Full Before
              </button>
            `
          : isBlink
            ? html`
                <button
                  class="ml-btn"
                  data-testid="media-compare-blink-flip"
                  @click=${() => {
                    this._blinkSide = toggleBlinkCompareSide(this._blinkSide);
                  }}
                >
                  Showing ${blinkBefore ? 'Before' : 'After'} (Space to flip)
                </button>
              `
            : nothing}
      </div>
    `;
  }

  private _renderVideoPair(pair: LightboxPair) {
    return html`
      <div class="ml-cmp-video-grid">
        <div class="ml-cmp-video-cell">
          <div class="ml-cmp-label ml-cmp-label-static">BEFORE</div>
          <video
            class="ml-cmp-video a"
            src=${gatewayVideoSrc(pair.before.url)}
            preload="metadata"
            @loadedmetadata=${() => this._syncPrimaryVideoState()}
            @timeupdate=${() => this._syncPrimaryVideoState()}
            @play=${() => this._syncPrimaryVideoState()}
            @pause=${() => this._syncPrimaryVideoState()}
            @ratechange=${() => this._syncPrimaryVideoState()}
            @seeked=${() => this._syncPrimaryVideoState()}
            @ended=${(event: Event) =>
              this._finishEvidencePlayback(event.currentTarget as HTMLVideoElement)}
          ></video>
        </div>
        <div class="ml-cmp-video-cell">
          <div class="ml-cmp-label ml-cmp-label-static">AFTER</div>
          <video
            class="ml-cmp-video b"
            src=${gatewayVideoSrc(pair.after.url)}
            preload="metadata"
            @loadedmetadata=${() => this._syncPrimaryVideoState()}
            @timeupdate=${() => this._syncPrimaryVideoState()}
            @play=${() => this._syncPrimaryVideoState()}
            @pause=${() => this._syncPrimaryVideoState()}
            @ratechange=${() => this._syncPrimaryVideoState()}
            @seeked=${() => this._syncPrimaryVideoState()}
            @ended=${(event: Event) =>
              this._finishEvidencePlayback(event.currentTarget as HTMLVideoElement)}
          ></video>
        </div>
      </div>
      ${this._renderVideoControls(true)}
    `;
  }

  static styles = [mediaLightboxStyles, acceptancePanelStyles];
}

declare global {
  interface HTMLElementTagNameMap {
    'media-lightbox': MediaLightbox;
  }
}

/** Open one existing shared viewer for actions that have no mounted gallery. */
export function openMediaLightbox(items: LightboxItem[], index = 0): void {
  const viewer = document.createElement('media-lightbox');
  viewer.items = items;
  viewer.selectedIndex = index;
  viewer.open = true;
  viewer.addEventListener('lightbox-close', () => viewer.remove(), { once: true });
  viewer.addEventListener('lightbox-navigate', (event) => {
    if (event instanceof CustomEvent && typeof event.detail?.index === 'number')
      viewer.selectedIndex = event.detail.index;
  });
  document.body.append(viewer);
}
