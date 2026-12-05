import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { guard } from 'lit/directives/guard.js';

import {
  type EvidenceReviewClaim,
  type EvidenceReviewModel,
  type EvidenceReviewOccurrence,
  evidenceReviewToc,
  type EvidenceReviewTocEntry,
  formatEvidenceReviewVideoTime,
} from '@farmslot/adapter-sdk/evidence';
import { acceptanceClaimLabel, type AcceptanceClaimRow } from '@farmslot/review-dispatch';

import './media-lightbox.js';
import './proof-step-details.js';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';
import type { AcceptanceClaimListActions } from '../progress-tracker/acceptance-claim-list.js';
import {
  renderVisualClaimJudgment,
  visualClaimJudgmentStyles,
} from '../workspace/visual-claim-judgment.js';
import { workspaceArtifactBasename } from '../workspace/workspace-artifacts.js';

import {
  evidenceRecordingPin,
  evidenceReviewerTimeline,
  INSPECTION_CONTEXT_CAPTION,
} from './evidence-reviewer-recording.js';
import {
  buildEvidenceReviewerStrip,
  shouldIgnoreReviewerKeyEvent,
  stepAdjacentClaimId,
} from './evidence-reviewer-strip-model.js';
import type { EvidenceReviewerView } from './evidence-reviewer-url-state.js';
import { gatewayMediaSrc } from './gateway-media-src.js';
import type { MediaLightbox } from './media-lightbox.js';
import { isVideoLightboxItem } from './media-lightbox-model.js';
import type { LightboxItem } from './media-lightbox-types.js';

/** What the review opens on: a criterion, its run's evidence, and the file the user chose. */
export interface EvidenceReviewerSelection {
  claimId: string;
  model: EvidenceReviewModel;
  /** The run's recording, when the criterion has one. */
  recording: LightboxItem | null;
  /** Serves a criterion's evidence file. */
  resolveUrl: (path: string) => string;
  /** The file the review was opened from: anything but the recording opens on itself. */
  opened?: LightboxItem;
  /** Each criterion's state and, where a person must look, Looks right / Issue. */
  judgments?: EvidenceReviewerJudgments;
  /** Where a shared link left the recording. */
  atMs?: number;
  timelinePage?: number;
  allowHistoricalTimeline?: boolean;
  recordingPath?: string;
  recordingRevision?: string;
  linkedRecordingUnavailable?: true;
  /** The step whose check a shared link left open, by trace index. */
  check?: number;
  /** Bumped each time the host applies a link: the review then shows that link's view. */
  link?: number;
}

/** The gate's verdicts on criteria, recorded from the review. */
export interface EvidenceReviewerJudgments extends Pick<
  AcceptanceClaimListActions,
  'busy' | 'feedback' | 'reviewReason' | 'changeReviewReason' | 'recordReview'
> {
  rows: readonly AcceptanceClaimRow[];
}

const NAV_WIDTH_KEY = 'farmslot:evidence-review-nav-width';
const DEFAULT_NAV_WIDTH = 340;
const TIMELINE_PAGE_SIZE = 25;

/** The criteria pane's width: 240-720px; CSS also keeps it under 60% of the review. */
export function clampReviewNavWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return DEFAULT_NAV_WIDTH;
  return Math.max(240, Math.min(720, Math.round(width)));
}

/**
 * Full-screen review of a run's evidence against its acceptance criteria: the
 * criteria on the left, each with its proof steps and screenshots; the chosen
 * moment of the recording, or the chosen screenshot, in the main view.
 */
@customElement('evidence-reviewer')
export class EvidenceReviewer extends LitElement {
  @property({ attribute: false }) selection: EvidenceReviewerSelection | null = null;
  @state() private claimId = '';
  /** The step last chosen, highlighted in the list. */
  @state() private activeStep: number | null = null;
  /** The step whose check the dialog shows. */
  @state() private checkStep: number | null = null;
  @state() private navWidth = clampReviewNavWidth(Number(localStorage.getItem(NAV_WIDTH_KEY)));
  /** List criteria in the order the recording reaches them, or by id. */
  @state() private order: 'video' | 'criteria' = 'video';
  /** The screenshot in the main view instead of the recording. */
  @state() private still: LightboxItem | null = null;
  @state() private timelineOpen = false;
  @state() private timelinePage = 0;
  @state() private timelineActiveStep: number | null = null;
  @query('media-lightbox') private player?: MediaLightbox;
  @query('nav') private nav?: HTMLElement;

  static styles = css`
    ${unsafeCSS(visualClaimJudgmentStyles())}
    .verdict {
      padding: 0 ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
    }
    .state {
      grid-column: 2 / -1;
      justify-self: start;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 8px;
      font-size: 11px;
      font-weight: 600;
      border-radius: 999px;
      background: color-mix(in srgb, currentColor 14%, transparent);
    }
    .state[data-tone='pending'] {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .state[data-tone='proven'],
    .state[data-tone='verified'],
    .state[data-tone='checked'] {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .state[data-tone='issue'] {
      color: ${unsafeCSS(colors.statusFail)};
    }
    :host {
      position: fixed;
      inset: 0;
      z-index: 60;
      display: flex;
      flex-direction: column;
      background: ${unsafeCSS(colors.bgBase)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 12px;
    }
    header {
      display: flex;
      flex-direction: column;
      gap: ${unsafeCSS(spacing.sm)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
      padding-top: calc(${unsafeCSS(spacing.sm)} + env(safe-area-inset-top, 0px));
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .header-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.md)};
    }
    .header-title {
      flex: 1;
      min-width: 0;
    }
    header h2 {
      margin: 0;
      font-size: 13px;
    }
    header p {
      margin: 2px 0 0;
      color: ${unsafeCSS(colors.textSecondary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ac-strip {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      min-width: 0;
    }
    .ac-progress {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      padding: 3px 10px;
      border-radius: 999px;
      border: 1px solid color-mix(in srgb, currentColor 40%, transparent);
      background: color-mix(in srgb, currentColor 12%, transparent);
      font-size: 11px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }
    .ac-progress[data-tone='ok'],
    .ac-dot[data-tone='ok'] {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .ac-progress[data-tone='warn'],
    .ac-dot[data-tone='warn'] {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .ac-progress[data-tone='fail'],
    .ac-dot[data-tone='fail'] {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .ac-progress[data-tone='muted'],
    .ac-dot[data-tone='muted'] {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .ac-pills {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-x: auto;
      min-width: 0;
      padding-bottom: 2px;
    }
    .ac-pills > span {
      display: inline-flex;
      flex-shrink: 0;
    }
    .ac-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      min-height: 28px;
      padding: 2px 10px;
      font: inherit;
      font-size: 11px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: ${unsafeCSS(colors.textSecondary)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 999px;
      cursor: pointer;
    }
    .ac-pill:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)}88;
    }
    .ac-pill[aria-current='true'] {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}22;
    }
    .ac-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: currentColor;
      flex-shrink: 0;
    }
    .ac-keys {
      flex-shrink: 0;
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 10px;
    }
    .btn {
      min-height: 36px;
      padding: 4px 12px;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      cursor: pointer;
    }
    .body {
      flex: 1;
      min-height: 0;
      display: grid;
      grid-template-columns: min(var(--nav-width), 60%) 6px minmax(0, 1fr);
    }
    .resize {
      cursor: col-resize;
      touch-action: none;
      background: ${unsafeCSS(colors.bgCardHover)};
      background-clip: content-box;
      padding: 0 2px;
    }
    .resize:hover,
    .resize:focus-visible {
      background: ${unsafeCSS(colors.accent)};
      padding: 0 1px;
      outline: none;
    }
    .order {
      display: flex;
      gap: 4px;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    }
    .order .btn {
      flex: 1;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .order .btn[aria-pressed='true'] {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}22;
    }
    nav {
      overflow: auto;
    }
    .claim {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 2px ${unsafeCSS(spacing.sm)};
      width: 100%;
      min-height: 44px;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      font: inherit;
      text-align: left;
      color: ${unsafeCSS(colors.textSecondary)};
      background: transparent;
      border: 0;
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
      cursor: pointer;
    }
    .claim[aria-current='true'] {
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.accent)}1f;
      box-shadow: inset 3px 0 0 ${unsafeCSS(colors.accent)};
    }
    .claim-id {
      font-weight: 700;
    }
    .claim-text {
      line-height: 1.35;
      max-height: 2.7em;
      overflow: hidden;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    .claim[aria-current='true'] .claim-text {
      max-height: none;
      display: block;
    }
    .muted {
      color: ${unsafeCSS(colors.textMuted)};
    }
    ol {
      list-style: none;
      margin: 0;
      padding: 0 0 ${unsafeCSS(spacing.sm)};
    }
    .recording-timeline > summary {
      cursor: pointer;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    }
    .recording-timeline .step {
      width: 100%;
      grid-template-columns: 6.5em 3em minmax(0, 1fr);
    }
    .step-row {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      padding-right: ${unsafeCSS(spacing.sm)};
    }
    .step {
      flex: 1;
      min-width: 0;
      display: grid;
      grid-template-columns: 4.5em 3em minmax(0, 1fr);
      gap: ${unsafeCSS(spacing.sm)};
      min-height: 36px;
      padding: 4px ${unsafeCSS(spacing.md)} 4px ${unsafeCSS(spacing.lg)};
      font: inherit;
      text-align: left;
      color: ${unsafeCSS(colors.textSecondary)};
      background: transparent;
      border: 0;
      cursor: pointer;
    }
    .step:hover:not(:disabled),
    .step[aria-current='true'] {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .ok {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .fail {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .detail {
      margin: 0 ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.sm)}
        calc(${unsafeCSS(spacing.lg)} + 4.5em);
      color: ${unsafeCSS(colors.textMuted)};
    }
    media-lightbox {
      display: block;
      min-height: 0;
    }
    .empty {
      display: flex;
      align-items: center;
      justify-content: center;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .stills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 0 ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
    }
    .still {
      width: 72px;
      height: 54px;
      padding: 0;
      overflow: hidden;
      background: #000;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 3px;
      cursor: pointer;
    }
    .still.inspection {
      width: 110px;
      height: 88px;
    }
    .still.inspection img {
      height: 54px;
    }
    .still.inspection span {
      display: block;
      font-size: 10px;
      line-height: 13px;
      padding: 2px;
    }
    .still-video {
      display: flex;
      align-items: center;
      justify-content: center;
      color: ${unsafeCSS(colors.textSecondary)};
      font: inherit;
    }
    .still[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .still img:not([src]) {
      color: transparent;
    }
    .still img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    @media (pointer: coarse) {
      .btn,
      .step,
      .claim {
        min-height: 44px;
      }
    }
    @media (max-width: 760px) {
      .body {
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: auto minmax(0, 40vh);
      }
      nav {
        order: 2;
        border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
      }
      .resize {
        display: none;
      }
    }
  `;

  private get model(): EvidenceReviewModel | undefined {
    return this.selection?.model;
  }

  private get recording(): LightboxItem | null {
    const selection = this.selection;
    if (!selection?.recording) return null;
    return {
      ...selection.recording,
      // The host's current model: a live run replaces it, and the item may carry an older one.
      evidenceModel: selection.model,
    };
  }

  /** The model's own path for the recording, which its timeline queries take. */
  private get videoPath(): string | undefined {
    const model = this.model;
    const recording = this.selection?.recording;
    if (!model || !recording) return undefined;
    return model.recordingForPath(recording.path)?.videoPath;
  }

  /** Criterion rows belong to the current trace. Retained traces have their own timeline. */
  private get criterionVideoPath(): string | undefined {
    const recording = this.selection?.recording;
    const source = recording && this.model?.recordingTimelineForPath(recording.path);
    return source?.current && source.timeline ? this.videoPath : undefined;
  }

  private get hasTimeline(): boolean {
    return this.selection?.recording
      ? (this.model?.recordingForPath(this.selection.recording.path)?.hasTimeline ?? false)
      : false;
  }

  /** Built once per model, recording and order: render and selection read it many times. */
  private tocs?: {
    model: EvidenceReviewModel;
    videoPath: string | undefined;
    byOrder: Map<'video' | 'criteria', EvidenceReviewTocEntry[]>;
  };

  /** The recording's table of contents, the one both clients' reviews read. */
  private toc(order: 'video' | 'criteria' = 'criteria'): EvidenceReviewTocEntry[] {
    const model = this.model;
    if (!model) return [];
    const videoPath = this.criterionVideoPath;
    if (this.tocs?.model !== model || this.tocs.videoPath !== videoPath)
      this.tocs = { model, videoPath, byOrder: new Map() };
    let entries = this.tocs.byOrder.get(order);
    if (!entries) {
      entries = evidenceReviewToc(model, videoPath, { order });
      this.tocs.byOrder.set(order, entries);
    }
    return entries;
  }

  /** The steps that prove the criterion, the same grouping the proof step list shows. */
  private steps(claim: EvidenceReviewClaim): readonly EvidenceReviewOccurrence[] {
    return this.toc().find((entry) => entry.claim.id === claim.id)?.steps ?? [];
  }

  private stepMs(step: EvidenceReviewOccurrence): number | null {
    if (this.failedVideoUrl && this.failedVideoUrl === this.recording?.url) return null;
    const path = this.criterionVideoPath;
    const duration =
      this.measuredDuration?.url === this.recording?.url ? this.measuredDuration?.ms : undefined;
    return path
      ? (this.model?.markerSeekMs(path, step.traceIndex, 'start', duration) ?? null)
      : null;
  }

  /** The criterion's screenshots, served like the rest of its evidence. */
  private stills(claim: EvidenceReviewClaim): LightboxItem[] {
    const resolve = this.selection?.resolveUrl;
    if (!resolve) return [];
    return (this.model?.claimMedia(claim.id).screenshots ?? []).map(({ artifact, inspection }) => ({
      url: resolve(artifact.artifactPath),
      path: artifact.artifactPath,
      purpose: 'screenshot',
      ...(inspection ? { caption: INSPECTION_CONTEXT_CAPTION } : {}),
    }));
  }

  /** Where the criterion's first recorded step starts, or null when none is in the recording. */
  private startMs(claim: EvidenceReviewClaim): number | null {
    return this.toc().find((entry) => entry.claim.id === claim.id)?.startMs ?? null;
  }

  private claimStartMs(): number | null {
    const claim = this.claim();
    return claim ? this.startMs(claim) : null;
  }

  private claim(): EvidenceReviewClaim | undefined {
    return this.model?.claims.find((candidate) => candidate.id === this.claimId);
  }

  /** Video order: by first recorded step, criteria the recording misses last. */
  private orderedClaims() {
    return this.toc(this.order).map(({ claim, startMs }) => ({ claim, start: startMs }));
  }

  /** The selection last applied; host re-renders that keep it change nothing. */
  private applied?: EvidenceReviewerSelection;
  private appliedClaim = '';
  private appliedModel?: EvidenceReviewModel;
  /** Where the recording should be once it shows: a criterion start, a step, or a resume point. */
  private pendingSeekMs: number | null = null;
  private pausePendingSeek = false;
  private resumeMs: number | null = null;

  protected willUpdate(changed: Map<string, unknown>): void {
    const selection = this.selection;
    if (!selection) return;
    // A link's moment and step check apply once, when the host applies that link.
    const newLink =
      changed.has('selection') &&
      (selection.link !== this.applied?.link ||
        (selection.link !== undefined &&
          this.applied?.linkedRecordingUnavailable &&
          !selection.linkedRecordingUnavailable));
    const reopened =
      newLink ||
      (changed.has('selection') &&
        (selection.claimId !== this.applied?.claimId ||
          selection.recording?.url !== this.applied?.recording?.url ||
          selection.opened?.path !== this.applied?.opened?.path));
    if (newLink) {
      this.player?.cancelPendingSeek();
      this.timelineOpen = selection.timelinePage !== undefined;
      this.timelinePage = selection.timelinePage ?? 0;
    } else if (selection.recording?.path !== this.applied?.recording?.path) {
      this.timelinePage = 0;
    }
    const previous = this.applied;
    this.applied = selection;
    if (reopened) this.claimId = selection.claimId;
    const claimChanged = this.claimId !== this.appliedClaim;
    if (!claimChanged && !reopened && selection.model === this.appliedModel) return;
    this.appliedClaim = this.claimId;
    this.appliedModel = selection.model;
    // A criterion whose own files do not list the recording still marks it by its steps;
    // never leave the previous criterion's clips on the timeline.
    const model = selection.model;
    if (
      this.claimId &&
      !(selection.recording && model.selectClaim(this.claimId, selection.recording.path)) &&
      !model.selectClaim(this.claimId)
    )
      model.clearSelection();
    if (!claimChanged && !reopened) {
      const path = selection.recording?.path;
      if (
        path &&
        previous &&
        !previous.model.recordingForPath(path) &&
        model.recordingForPath(path)
      )
        this.announce(this.shown);
      return;
    }
    // A refreshed evidence model keeps what is on screen; a new criterion or file starts over.
    const claim = this.claim();
    const opened =
      reopened && selection.opened && !isVideoLightboxItem(selection.opened)
        ? selection.opened
        : undefined;
    this.activeStep = null;
    this.timelineActiveStep = null;
    this.resumeMs = null;
    const start = claim ? this.startMs(claim) : null;
    const linkedAt = newLink && !selection.linkedRecordingUnavailable ? selection.atMs : undefined;
    this.pausePendingSeek = linkedAt !== undefined;
    const explicitVideo =
      reopened &&
      (selection.opened
        ? isVideoLightboxItem(selection.opened)
        : Boolean(selection.recordingPath && !selection.linkedRecordingUnavailable));
    const linkedCheck =
      newLink &&
      !selection.linkedRecordingUnavailable &&
      claim &&
      this.steps(claim).some((step) => step.traceIndex === selection.check)
        ? selection.check
        : undefined;
    this.checkStep = linkedCheck ?? null;
    // Choosing a criterion shows its proof: the recording at its first step, or its
    // first screenshot when the recording does not cover it.
    if (
      opened ||
      !this.recording ||
      (linkedAt === undefined &&
        !explicitVideo &&
        start === null &&
        this.hasTimeline &&
        claim &&
        this.stills(claim).length)
    ) {
      this.still = opened ?? (claim ? (this.stills(claim)[0] ?? null) : null);
      this.pendingSeekMs = null;
    } else {
      this.still = null;
      this.pendingSeekMs = linkedAt ?? this.openedMomentMs(reopened) ?? start;
    }
    this.announce({
      ...(this.still
        ? { path: this.still.path }
        : {
            ...(explicitVideo && this.recording ? { path: this.recording.path } : {}),
            ...(linkedAt !== undefined ? { atMs: linkedAt } : {}),
          }),
      ...(linkedCheck !== undefined ? { check: linkedCheck } : {}),
      ...(newLink && !selection.linkedRecordingUnavailable
        ? { recordingPath: selection.recordingPath }
        : {}),
    });
  }

  /** A recording opened at a step (a moment link) starts there, not at the criterion start. */
  private openedMomentMs(reopened: boolean): number | null {
    const opened = this.selection?.opened;
    const path = this.videoPath;
    if (!reopened || !opened || opened.initialTraceIndex === undefined || !path) return null;
    return (
      this.model?.markerSeekMs(
        path,
        opened.initialTraceIndex,
        opened.initialTracePhase ?? 'start',
      ) ?? null
    );
  }

  /** The view to report once this update lands, so the host can put it in the link. */
  private announced: EvidenceReviewerView | null = null;
  /** The view last reported, which opening or closing a step's check keeps. */
  private shown: Omit<EvidenceReviewerView, 'claimId'> = {};

  private announce(view: Omit<EvidenceReviewerView, 'claimId'> = {}) {
    if (
      !this.claimId ||
      (this.selection?.linkedRecordingUnavailable &&
        (this.selection.recordingPath || this.selection.recordingRevision))
    )
      return;
    const opened = this.selection?.opened;
    const recordingPath = this.selection?.recording?.path;
    const timedFile =
      opened && isVideoLightboxItem(opened)
        ? opened.path
        : this.shown.path === recordingPath
          ? recordingPath
          : undefined;
    const {
      timelinePage: _page,
      recordingPath: linkedRecordingPath,
      recordingRevision: _revision,
      ...moment
    } = view;
    this.shown = {
      ...moment,
      ...(!moment.path && this.timelineOpen && recordingPath
        ? { path: recordingPath }
        : moment.atMs !== undefined && !moment.path && timedFile
          ? { path: timedFile }
          : {}),
      ...(this.timelineOpen ? { timelinePage: this.timelinePage } : {}),
      ...(this.model &&
      recordingPath &&
      (this.timelineOpen ||
        this.shown.recordingPath ||
        linkedRecordingPath ||
        moment.atMs !== undefined ||
        moment.path === recordingPath)
        ? evidenceRecordingPin(this.model, recordingPath)
        : {}),
    };
    this.announced = { claimId: this.claimId, ...this.shown };
    this.requestUpdate();
  }

  protected updated(): void {
    if (this.announced) {
      const view = this.announced;
      this.announced = null;
      this.dispatchEvent(new CustomEvent('reviewer-view', { detail: view }));
    }
    if (this.still || this.pendingSeekMs === null) return;
    const ms = this.pendingSeekMs;
    this.pendingSeekMs = null;
    this.player?.seekToMs(ms, this.recording?.url, this.pausePendingSeek);
    this.pausePendingSeek = false;
  }

  private playerItems(): LightboxItem[] {
    const item = this.still ?? this.recording;
    if (!item) return [];
    // Same file and model, same array: the player keeps its video element and timeline.
    if (this.cachedItems?.[0]?.url !== item.url || this.cachedModel !== this.model)
      this.cachedItems = [item];
    this.cachedModel = this.model;
    return this.cachedItems;
  }

  private cachedItems?: LightboxItem[];
  private cachedModel?: EvidenceReviewModel;

  private chooseClaim(claim: EvidenceReviewClaim) {
    this.claimId = claim.id;
    this.dispatchEvent(new CustomEvent('reviewer-claim', { detail: { claimId: claim.id } }));
  }

  private chooseStep(traceIndex: number, ms: number, recordingPath?: string) {
    this.activeStep = recordingPath ? null : traceIndex;
    this.timelineActiveStep = recordingPath ? traceIndex : null;
    this.announce({
      atMs: ms,
      path: recordingPath ?? this.recording?.path,
      ...(this.checkStep !== null ? { check: this.checkStep } : {}),
    });
    this.showVideo(ms);
  }

  private showCheck(step: EvidenceReviewOccurrence) {
    this.checkStep = step.traceIndex;
    this.announce({ ...this.shown, check: step.traceIndex });
  }

  /** The step's check closed (Close, Escape): the link drops it. */
  private onCheckClosed() {
    if (this.checkStep === null) return;
    this.checkStep = null;
    const { check: _closed, ...view } = this.shown;
    this.announce(view);
  }

  /** Where a drag on the pane edge started, while it lasts. */
  private dragFrom: { x: number; width: number } | null = null;

  private startResize(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.dragFrom = { x: event.clientX, width: this.nav?.offsetWidth ?? this.navWidth };
  }

  private moveResize(event: PointerEvent) {
    if (!this.dragFrom) return;
    this.navWidth = clampReviewNavWidth(this.dragFrom.width + event.clientX - this.dragFrom.x);
  }

  private endResize() {
    if (!this.dragFrom) return;
    this.dragFrom = null;
    localStorage.setItem(NAV_WIDTH_KEY, String(this.navWidth));
  }

  /** Arrow keys on the pane edge resize it; the player must not take them. */
  private keyResize(event: KeyboardEvent) {
    const delta = event.key === 'ArrowLeft' ? -24 : event.key === 'ArrowRight' ? 24 : 0;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    this.navWidth = clampReviewNavWidth((this.nav?.offsetWidth ?? this.navWidth) + delta);
    localStorage.setItem(NAV_WIDTH_KEY, String(this.navWidth));
  }

  private showStill(item: LightboxItem) {
    if (!this.still) this.resumeMs = this.player?.currentTimeMs() ?? null;
    this.still = item;
    this.announce({ path: item.path });
  }

  /** Back to the recording: at the given moment, where it was, or at the criterion's start. */
  private showVideo(ms: number | null = this.resumeMs ?? this.claimStartMs()) {
    if (this.still) this.still = null;
    if (ms === null) return;
    if (this.player?.currentTimeMs() != null) this.player.seekToMs(ms, this.recording?.url);
    else this.pendingSeekMs = ms;
  }

  /** The criterion's files in the host gallery. */
  private showFiles() {
    this.dispatchEvent(new CustomEvent('reviewer-files', { detail: { claimId: this.claimId } }));
  }

  /** Escape closes without a player; [ and ] step between criteria when not typing or in an overlay. */
  private onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape' && !this.player) {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.key !== '[' && event.key !== ']') return;
    if (
      this.checkStep !== null ||
      Boolean(document.fullscreenElement) ||
      Boolean(this.player?.shadowRoot?.fullscreenElement) ||
      shouldIgnoreReviewerKeyEvent(event)
    ) {
      return;
    }
    const ordered = this.orderedClaims();
    const nextId = stepAdjacentClaimId(
      ordered.map(({ claim }) => claim.id),
      this.claimId,
      event.key === '[' ? -1 : 1,
    );
    if (!nextId) return;
    const target = ordered.find(({ claim }) => claim.id === nextId)?.claim;
    if (!target) return;
    event.preventDefault();
    this.chooseClaim(target);
  };

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('keydown', this.onKey);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this.onKey);
  }

  private close() {
    this.dispatchEvent(new CustomEvent('reviewer-close'));
  }

  private row(claim: EvidenceReviewClaim): AcceptanceClaimRow | undefined {
    return this.selection?.judgments?.rows.find((row) => row.id === claim.id);
  }

  /** Looks right / Issue for the criterion on screen, where a person must judge it. */
  private renderVerdict(claim: EvidenceReviewClaim) {
    const judgments = this.selection?.judgments;
    const judgment = this.row(claim)?.judgment;
    if (!judgments || !judgment || judgment.claim.status?.proofMode === 'state') return nothing;
    return html`<div class="verdict">
      ${renderVisualClaimJudgment({
        row: judgment,
        busy: judgments.busy || !judgments.recordReview,
        feedback: judgments.feedback,
        reason: judgments.reviewReason?.(claim.id) ?? '',
        changeReason: (reason) => judgments.changeReviewReason?.(claim.id, reason),
        record: (verdict) => judgments.recordReview?.(claim.id, verdict),
      })}
    </div>`;
  }

  private renderSteps(claim: EvidenceReviewClaim) {
    const steps = this.steps(claim);
    if (!steps.length)
      return html`<ol>
        <li class="detail">No recorded steps.</li>
      </ol>`;
    return html`<ol>
      ${steps.map((step) => {
        const ms = this.stepMs(step);
        return html`<li class="step-row">
          <button
            class="step"
            aria-current=${this.activeStep === step.traceIndex}
            ?disabled=${ms === null}
            title=${ms === null
              ? this.recording && !this.hasTimeline
                ? 'Untimed recording; no measured step position'
                : 'Not in the recording'
              : ''}
            @click=${() => ms !== null && this.chooseStep(step.traceIndex, ms)}
          >
            <span class="muted"
              >${ms === null ? '—' : formatEvidenceReviewVideoTime(ms / 1000, false)}</span
            >
            <span class=${step.ok ? 'ok' : 'fail'}>${step.ok ? 'pass' : 'fail'}</span>
            <span>${step.intent}</span>
          </button>
          <proof-step-details
            .step=${step}
            heading=${`${claim.id} · step ${ms === null ? (this.recording && !this.hasTimeline ? 'untimed' : 'not in the recording') : formatEvidenceReviewVideoTime(ms / 1000, false)}`}
            .open=${this.checkStep === step.traceIndex}
            @proof-step-details-toggle=${(event: CustomEvent<{ open: boolean }>) =>
              event.detail.open ? this.showCheck(step) : this.onCheckClosed()}
          ></proof-step-details>
        </li>`;
      })}
    </ol>`;
  }

  private measuredDuration?: { url: string; ms: number };
  private failedVideoUrl?: string;

  private clearSelectedSeek() {
    this.pendingSeekMs = null;
    this.activeStep = null;
    this.timelineActiveStep = null;
    const { atMs: _unavailable, ...view } = this.shown;
    this.announce(view);
    this.requestUpdate();
  }

  private onVideoFailure(url: string, retriable: boolean) {
    if (url !== this.recording?.url) return;
    this.failedVideoUrl = url;
    if (retriable) {
      this.activeStep = null;
      this.timelineActiveStep = null;
      this.requestUpdate();
    } else {
      this.clearSelectedSeek();
    }
  }

  private onVideoMetadata() {
    const url = this.recording?.url;
    const ms = url ? this.player?.videoDurationMs(url) : undefined;
    if (url && ms !== undefined) {
      this.measuredDuration = { url, ms };
      if (this.failedVideoUrl === url) this.failedVideoUrl = undefined;
    }
    this.requestUpdate();
  }

  private timeline?: {
    model: EvidenceReviewModel;
    path: string;
    allowHistorical: boolean;
    projection: ReturnType<typeof evidenceReviewerTimeline>;
  };

  private renderRecordingTimeline(model: EvidenceReviewModel, path: string) {
    const allowHistorical = this.selection?.allowHistoricalTimeline ?? false;
    if (
      this.timelineOpen &&
      (this.timeline?.model !== model ||
        this.timeline.path !== path ||
        this.timeline.allowHistorical !== allowHistorical)
    )
      this.timeline = {
        model,
        path,
        allowHistorical,
        projection: evidenceReviewerTimeline(
          model,
          path,
          this.timeline?.projection,
          allowHistorical,
        ),
      };
    const projection = this.timelineOpen ? this.timeline?.projection : undefined;
    return html`<details
      class="recording-timeline"
      data-testid="recording-timeline"
      ?open=${this.timelineOpen}
      @toggle=${(event: Event) => {
        const details = event.currentTarget as HTMLDetailsElement;
        if (this.timelineOpen === details.open) return;
        this.timelineOpen = details.open;
        this.announce(this.shown);
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === ' ') event.stopPropagation();
      }}
    >
      <summary>
        Recording timeline${projection?.stepCount ? ` · ${projection.stepCount} steps` : ''}
      </summary>
      ${this.timelineOpen ? this.renderTimelineRows(projection, model, path) : nothing}
    </details>`;
  }

  private showTimelinePage(page: number): void {
    this.timelinePage = page;
    this.announce(this.shown);
  }

  private renderTimelineRows(
    projection: ReturnType<typeof evidenceReviewerTimeline>,
    model: EvidenceReviewModel,
    path: string,
  ) {
    if (!projection?.stepCount)
      return html`<p class="detail">Timeline unavailable for this recording.</p>`;
    const { stepCount } = projection;
    const lastPage = Math.ceil(stepCount / TIMELINE_PAGE_SIZE) - 1;
    const page = Math.min(this.timelinePage, lastPage);
    const offset = page * TIMELINE_PAGE_SIZE;
    const rows = projection.page(
      offset,
      TIMELINE_PAGE_SIZE,
      model,
      this.measuredDuration?.url === this.recording?.url ? this.measuredDuration?.ms : undefined,
    );
    const failed = Boolean(this.failedVideoUrl && this.failedVideoUrl === this.recording?.url);
    return html`
      ${failed ? html`<p class="detail" role="status">Recording could not load.</p>` : nothing}
      <ol>
        ${guard([rows, this.timelineActiveStep, path, failed], () =>
          rows.map(
            ({ traceIndex, atMs, timeLabel, intent, ok }) =>
              html`<li>
                <button
                  class="step"
                  data-trace-index=${traceIndex}
                  aria-current=${this.timelineActiveStep === traceIndex}
                  ?disabled=${failed || atMs === null}
                  @click=${() =>
                    !failed && atMs !== null && this.chooseStep(traceIndex, atMs, path)}
                >
                  <span class="muted">${timeLabel}</span>
                  <span class=${ok ? 'ok' : 'fail'}>${ok ? 'pass' : 'fail'}</span>
                  <span>${intent}</span>
                </button>
              </li>`,
          ),
        )}
      </ol>
      ${lastPage
        ? html`<div class="order" aria-label="Timeline pages">
            <button
              class="btn"
              ?disabled=${page === 0}
              @click=${() => this.showTimelinePage(page - 1)}
            >
              Previous steps
            </button>
            <span class="muted"
              >${offset + 1}–${Math.min(offset + TIMELINE_PAGE_SIZE, stepCount)} of
              ${stepCount}</span
            >
            <button
              class="btn"
              ?disabled=${page === lastPage}
              @click=${() => this.showTimelinePage(page + 1)}
            >
              Next steps
            </button>
          </div>`
        : nothing}
    `;
  }

  /** The recording and the criterion's screenshots, one tap each into the main view. */
  private renderMedia(claim: EvidenceReviewClaim) {
    const stills = this.stills(claim);
    if (!stills.length) return nothing;
    return html`<div class="stills" role="group" aria-label="Evidence">
      ${this.recording
        ? html`<button
            class="still still-video"
            aria-pressed=${!this.still}
            title="Recording"
            @click=${() => {
              this.announce({ path: this.recording?.path });
              this.showVideo();
            }}
          >
            Video
          </button>`
        : nothing}
      ${stills.map(
        (item) =>
          html`<button
            class=${item.caption ? 'still inspection' : 'still'}
            aria-pressed=${this.still?.path === item.path}
            title=${item.caption ? `${item.caption}: ${item.path}` : item.path}
            @click=${() => this.showStill(item)}
          >
            <img src=${gatewayMediaSrc(item.url)} alt=${workspaceArtifactBasename(item.path)} />
            ${item.caption ? html`<span class="muted">Inspection · not AC-bound</span>` : nothing}
          </button>`,
      )}
    </div>`;
  }

  render() {
    const model = this.model;
    if (!model || !this.selection) return nothing;
    if (this.selection.recordingRevision && this.selection.linkedRecordingUnavailable)
      return html`<header>
        <p role="status">The recording in this link is unavailable.</p>
        <button class="btn" data-testid="evidence-review-close" @click=${() => this.close()}>
          Close
        </button>
      </header>`;
    const current = this.claim();
    const row = current ? this.row(current) : undefined;
    const ordered = this.orderedClaims();
    const toneById = new Map(
      (this.selection.judgments?.rows ?? []).map((entry) => [entry.id, entry.tone] as const),
    );
    const strip = buildEvidenceReviewerStrip(
      ordered.map(({ claim }) => claim),
      toneById,
    );
    const claimById = new Map(ordered.map(({ claim }) => [claim.id, claim] as const));
    const items = this.playerItems().map((item) =>
      row && !item.caption ? { ...item, caption: acceptanceClaimLabel(row) } : item,
    );
    return html`
      <header>
        <div class="header-top">
          <div class="header-title">
            <h2>Evidence review${current ? html` · ${current.id}` : nothing}</h2>
            ${current
              ? html`<p data-testid="evidence-review-criterion">${current.text}</p>`
              : nothing}
          </div>
          <button class="btn" data-testid="evidence-review-close" @click=${() => this.close()}>
            Close
          </button>
        </div>
        ${strip.total > 0
          ? html`<div
              class="ac-strip"
              data-testid="evidence-review-ac-strip"
              aria-label="Acceptance criteria progress"
            >
              <span
                class="ac-progress"
                data-testid="evidence-review-ac-progress"
                data-tone=${strip.progressTone}
              >
                <span class="ac-dot" data-tone=${strip.progressTone}></span>
                ${strip.progressLabel}
              </span>
              <div class="ac-pills" role="list">
                ${strip.items.map((item) => {
                  const claim = claimById.get(item.id);
                  return html`<span role="listitem">
                    <button
                      class="ac-pill"
                      data-testid=${`evidence-review-ac-pill-${item.id}`}
                      aria-current=${item.id === this.claimId}
                      title=${`${item.id}: ${item.text}`}
                      @click=${() => claim && this.chooseClaim(claim)}
                    >
                      <span class="ac-dot" data-tone=${item.tone}></span>
                      <span>${item.shortLabel}</span>
                    </button>
                  </span>`;
                })}
              </div>
              <span class="ac-keys" title="Use [ and ] to switch criteria">[ / ]</span>
            </div>`
          : nothing}
      </header>
      <div class="body" style="--nav-width:${this.navWidth}px">
        <nav aria-label="Evidence navigation">
          <div class="order" role="group" aria-label="Order">
            ${(
              [
                ['video', 'Video order'],
                ['criteria', 'AC order'],
              ] as const
            ).map(
              ([order, label]) =>
                html`<button
                  class="btn"
                  aria-pressed=${this.order === order}
                  @click=${() => (this.order = order)}
                >
                  ${label}
                </button>`,
            )}
          </div>
          ${this.selection.recordingPath && this.selection.linkedRecordingUnavailable
            ? html`<p class="muted" role="status">The recording in this link is unavailable.</p>`
            : nothing}
          ${this.selection.recording
            ? this.renderRecordingTimeline(model, this.selection.recording.path)
            : nothing}
          ${ordered.map(({ claim, start }) => {
            const selected = claim.id === this.claimId;
            return html`<button
                class="claim"
                aria-current=${selected}
                @click=${() => this.chooseClaim(claim)}
              >
                <span class="claim-id">${claim.id}</span>
                <span class="claim-text">${claim.text}</span>
                ${this.row(claim)
                  ? html`<span class="state" data-tone=${this.row(claim)!.tone}
                      >${acceptanceClaimLabel(this.row(claim)!)}</span
                    >`
                  : nothing}
                <span class="muted"
                  >${start === null
                    ? this.recording && !this.hasTimeline
                      ? 'Untimed recording'
                      : claim.status?.proofMode === 'review'
                        ? 'Code review'
                        : 'No recording'
                    : formatEvidenceReviewVideoTime(start / 1000, false)}</span
                >
              </button>
              ${selected
                ? html`${this.renderVerdict(claim)}${this.renderMedia(claim)}${this.renderSteps(
                    claim,
                  )}`
                : nothing}`;
          })}
        </nav>
        <div
          class="resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize criteria list"
          aria-valuemin="240"
          aria-valuemax="720"
          aria-valuenow=${this.navWidth}
          tabindex="0"
          @pointerdown=${(event: PointerEvent) => this.startResize(event)}
          @pointermove=${(event: PointerEvent) => this.moveResize(event)}
          @pointerup=${() => this.endResize()}
          @pointercancel=${() => this.endResize()}
          @keydown=${(event: KeyboardEvent) => this.keyResize(event)}
        ></div>
        ${items.length
          ? html`<media-lightbox
              embedded
              open
              owns-keys
              hide-timeline
              .confine=${false}
              .autoplay=${this.selection.atMs === undefined}
              .items=${items}
              .selectedIndex=${0}
              .expandLabel=${current?.evidence.length ? 'All files' : ''}
              @lightbox-expand=${() => this.showFiles()}
              @lightbox-video-metadata=${() => this.onVideoMetadata()}
              @lightbox-seek-unavailable=${() => this.clearSelectedSeek()}
              @lightbox-video-error=${(event: CustomEvent<{ url: string; retriable: boolean }>) =>
                this.onVideoFailure(event.detail.url, event.detail.retriable)}
              @lightbox-moment=${(event: CustomEvent<{ ms: number }>) =>
                this.announce({
                  atMs: event.detail.ms,
                  ...(this.checkStep !== null ? { check: this.checkStep } : {}),
                })}
              @lightbox-close=${() => this.close()}
            ></media-lightbox>`
          : html`<div class="empty">No recording or screenshot for this criterion.</div>`}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'evidence-reviewer': EvidenceReviewer;
  }
}
