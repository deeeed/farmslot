import { LitElement } from 'lit';
import { property, state } from 'lit/decorators.js';

import type { ArtifactKind } from '../../utils/artifact-kind.js';
import type { MdFetchEntry } from '../../utils/markdown.js';

import type { HtmlPreviewMode } from './media-lightbox-html.js';
import type { ImageCompareBlinkSide, ImageCompareLayout } from './media-lightbox-model.js';
import type { LightboxItem, LightboxPair } from './media-lightbox-types.js';
import type { CaptionSource } from './screenshot-caption.js';

export const MD_CACHE_LIMIT = 50;

export abstract class MediaLightboxState extends LitElement {
  @property({ type: Boolean }) open = false;
  /** Render in place inside a host pane: no overlay, filmstrip, close or global keys. */
  @property({ type: Boolean, reflect: true }) embedded = false;
  /** Keep playback and seeking inside the selected criterion's clips; off plays the whole recording. */
  @property({ type: Boolean }) confine = true;
  /** An embedded viewer that fills the screen still answers the player keys. */
  @property({ type: Boolean, attribute: 'owns-keys' }) ownsKeys = false;
  /** Label of the embedded viewer's button that hands the file back to the host. */
  @property({ attribute: 'expand-label' }) expandLabel = 'Full view';
  /** The host lists the recording's steps itself, so the player omits its own step timeline. */
  @property({ type: Boolean, attribute: 'hide-timeline' }) hideTimeline = false;
  /** The host can open the file in its full-screen criterion review (`lightbox-review`). */
  @property({ type: Boolean }) reviewable = false;
  @property({ type: Number }) selectedIndex = 0;
  @property({ attribute: false }) items: LightboxItem[] = [];
  @property({ attribute: false }) pairs: LightboxPair[] = [];
  @property() mode: 'single' | 'compare' = 'single';
  @property({ type: Number }) pairIndex = 0;
  @property() scopeLabel = '';
  @property({ type: Number }) totalItems = 0;

  /** Titles screenshots by path for items without a model of their own. */
  @property({ attribute: false }) captions: CaptionSource | null = null;
  @state() protected _zoom = 1;
  @state() protected _maximized = false;
  @state() protected _panX = 0;
  @state() protected _panY = 0;
  @state() protected _broken = new Set<number>();
  @state() protected _divider = 50; // percent, for image compare
  @state() protected _imageCompareLayout: ImageCompareLayout = 'slider';
  @state() protected _blinkSide: ImageCompareBlinkSide = 'before';
  @state() protected _kindFilter: ArtifactKind | 'all' = 'all';
  @state() protected _htmlMode: HtmlPreviewMode = 'preview';
  @state() protected _mdCacheVersion = 0; // bumped to trigger re-render when _mdCache updates
  @state() protected _videoTime = 0;
  @state() protected _videoDuration = 0;
  @state() protected _videoPaused = true;
  @state() protected _videoRate = 1;
  // Shared text-fetch cache: stores rendered Markdown HTML for .md/.markdown
  // entries AND pretty-printed JSON for .json entries (entries are keyed by
  // URL so collisions don't happen). Naming kept as `_mdCache` for history
  // even though it now holds both — rename when a third format lands.
  protected _mdCache = new Map<string, MdFetchEntry<string>>();
  protected _panning = false;
  protected _panStartX = 0;
  protected _panStartY = 0;
  /** The pointer moved while panning, so the release is a drag rather than a click. */
  protected _panMoved = false;
  /** The viewer itself is the browser's fullscreen element. */
  @state() protected _fullscreen = false;
  protected _draggingDivider = false;
  protected _videoSyncing = false;
}
