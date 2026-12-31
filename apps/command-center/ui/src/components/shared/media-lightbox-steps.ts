// Recorded steps in the media lightbox: bookmarks on the scrubber, the synced
// subtitle over the video, and the grouped step timeline below the player.
import { css, html, nothing, unsafeCSS } from 'lit';

import {
  type EvidenceReviewModel,
  type EvidenceReviewTimelineGroup,
  formatEvidenceReviewVideoTime,
} from '@farmslot/adapter-sdk/evidence';
import type { RecipeRecordingMarker, RecipeRecordingTimelineDocument } from '@farmslot/protocol';

import { colors, radii } from '../../styles/theme-tokens.js';

export interface LightboxStep {
  marker: RecipeRecordingMarker;
  /** The moment the bookmark shows; a step already running at the first frame has only its end. */
  phase: 'start' | 'end';
  seekMs: number;
  /** From here the subtitle names this step, until the next one starts. */
  startMs: number;
}

/** The steps the recording shows, in playback order. Steps outside the footage are left out. */
export function recordedLightboxSteps(
  markers: readonly RecipeRecordingMarker[],
  seek: (marker: RecipeRecordingMarker, phase: 'start' | 'end') => number | null,
): LightboxStep[] {
  return markers
    .flatMap((marker): LightboxStep[] => {
      const start = seek(marker, 'start');
      if (start !== null) return [{ marker, phase: 'start', seekMs: start, startMs: start }];
      const end = seek(marker, 'end');
      return end === null ? [] : [{ marker, phase: 'end', seekMs: end, startMs: 0 }];
    })
    .sort((a, b) => a.startMs - b.startMs || a.marker.traceIndex - b.marker.traceIndex);
}

/** Every recorded step, or only the selected criterion's while playback is confined to it. */
export function videoLightboxSteps(
  model: EvidenceReviewModel,
  timing: RecipeRecordingTimelineDocument,
  mediaDurationMs: number,
  confine: boolean,
): LightboxStep[] {
  const markers =
    confine && model.selection?.claimId
      ? model
          .timelineGroups(timing.videoPath, undefined, mediaDurationMs)
          .flatMap((group) => group.markers)
      : timing.markers;
  return recordedLightboxSteps(markers, (marker, phase) =>
    model.markerSeekMs(timing.videoPath, marker.traceIndex, phase, mediaDurationMs),
  );
}

/** Position of the last step started at `timeMs`, or -1 before the first one. */
export function activeLightboxStep(steps: readonly LightboxStep[], timeMs: number): number {
  // A seek lands on the nearest frame clock tick, which can round below the step's own start.
  return steps.filter((step) => step.startMs <= timeMs + 1).length - 1;
}

const stepLabel = (marker: RecipeRecordingMarker): string => marker.intent ?? marker.nodeId;

export function renderStepSubtitle(
  steps: readonly LightboxStep[],
  timeMs: number,
  paused: boolean,
) {
  const index = activeLightboxStep(steps, timeMs);
  const step = steps[index];
  if (!step) return nothing;
  const { marker } = step;
  return html`<div
    class="ml-subtitle ${marker.ok ? '' : 'failed'}"
    data-testid="video-subtitle"
    data-trace-index=${marker.traceIndex}
    aria-live=${paused ? 'polite' : 'off'}
  >
    <strong>${marker.ok ? '✓ Pass' : '✗ Fail'}</strong>
    <span>${stepLabel(marker)}</span>
    <small>${index + 1}/${steps.length}</small>
  </div>`;
}

const bookmarkLabel = ({ marker, seekMs }: LightboxStep): string =>
  `${stepLabel(marker)} · ${formatEvidenceReviewVideoTime(seekMs / 1000)} · ${marker.ok ? 'passed' : 'failed'}`;

/** Every bookmark under the pointer: steps can sit a pixel apart and cover each other. */
function stepsUnderPointer(steps: readonly LightboxStep[], event: MouseEvent): LightboxStep[] {
  const clicked = event.currentTarget as HTMLElement;
  const buttons = [...(clicked.parentElement?.children ?? [])];
  const under = steps.filter((_, index) => {
    const box = buttons[index]?.getBoundingClientRect();
    // A click position is a whole pixel; the marks are not.
    return box && event.clientX >= box.left - 1 && event.clientX <= box.right + 1;
  });
  // A click without a pointer position means the button itself.
  const own = steps[buttons.indexOf(clicked)];
  return own && !under.includes(own) ? [own] : under;
}

export function renderStepBookmarks(
  steps: readonly LightboxStep[],
  timeMs: number,
  durationMs: number,
  onSelect: (steps: LightboxStep[]) => void,
) {
  if (!steps.length || durationMs <= 0) return nothing;
  const active = steps[activeLightboxStep(steps, timeMs)];
  return html`<div class="ml-bookmarks" role="group" aria-label="Recorded steps">
    ${steps.map((step) => {
      const { marker } = step;
      const label = bookmarkLabel(step);
      // Steps can sit a pixel apart; Previous/Next step reach every one from the keyboard.
      return html`<button
        class="ml-bookmark ${marker.ok ? '' : 'failed'} ${step === active ? 'active' : ''}"
        data-testid="video-bookmark"
        data-trace-index=${marker.traceIndex}
        tabindex="-1"
        title=${label}
        aria-label=${label}
        aria-current=${step === active ? 'step' : 'false'}
        style=${`--at:${Math.min(step.seekMs / durationMs, 1)}`}
        @click=${(event: MouseEvent) => onSelect(stepsUnderPointer(steps, event))}
      ></button>`;
    })}
  </div>`;
}

/** The steps behind one clicked spot of the scrubber, one button each. */
export function renderStepPicker(
  steps: readonly LightboxStep[],
  onSelect: (step: LightboxStep) => void,
) {
  if (!steps.length) return nothing;
  return html`<div
    class="ml-step-picker"
    role="group"
    aria-label="Steps at this point"
    data-testid="video-step-picker"
  >
    ${steps.map(
      (step) =>
        html`<button
          class="ml-btn ${step.marker.ok ? '' : 'failed'}"
          data-testid="video-step-choice"
          data-trace-index=${step.marker.traceIndex}
          @click=${() => onSelect(step)}
        >
          ${bookmarkLabel(step)}
        </button>`,
    )}
  </div>`;
}

export function renderStepControls(
  steps: readonly LightboxStep[],
  timeMs: number,
  subtitles: { shown: boolean; toggle: () => void } | null,
  onSelect: (step: LightboxStep) => void,
) {
  if (!steps.length) return nothing;
  const previous = steps.filter((step) => step.seekMs < timeMs - 1).at(-1);
  const next = steps.find((step) => step.seekMs > timeMs + 1);
  return html`<button
      class="ml-btn"
      data-testid="video-previous-step"
      title=${previous ? bookmarkLabel(previous) : ''}
      ?disabled=${!previous}
      @click=${() => previous && onSelect(previous)}
    >
      Previous step
    </button>
    <button
      class="ml-btn"
      data-testid="video-next-step"
      title=${next ? bookmarkLabel(next) : ''}
      ?disabled=${!next}
      @click=${() => next && onSelect(next)}
    >
      Next step
    </button>
    ${subtitles
      ? html`<button
          class="ml-btn ${subtitles.shown ? 'active' : ''}"
          data-testid="video-subtitles-toggle"
          aria-pressed=${subtitles.shown}
          title="Show the running step over the video"
          @click=${subtitles.toggle}
        >
          Subtitles
        </button>`
      : nothing}`;
}

export interface StepTimelineView {
  model: EvidenceReviewModel | undefined;
  timing: RecipeRecordingTimelineDocument;
  mediaDurationMs: number;
  groupOpen: ReadonlyMap<string, boolean>;
  onGroupToggle: (group: EvidenceReviewTimelineGroup, element: HTMLDetailsElement) => void;
  onGroupSelect: (group: EvidenceReviewTimelineGroup) => void;
  onMarkerSelect: (marker: RecipeRecordingMarker, phase: 'start' | 'end') => void;
}

function renderMarkerPhase(
  view: StepTimelineView,
  marker: RecipeRecordingMarker,
  phase: 'start' | 'end',
) {
  const { model, timing, mediaDurationMs } = view;
  const bounds = phase === 'start' ? marker.startRangeMs : marker.endRangeMs;
  const seekMs =
    model?.markerSeekMs(timing.videoPath, marker.traceIndex, phase, mediaDurationMs) ?? null;
  const outside = seekMs === null;
  const frame = outside
    ? null
    : (model?.displayedFrameRangeMs(timing.videoPath, seekMs, mediaDurationMs) ?? null);
  return html`<button
    class="ml-btn"
    data-testid="video-marker"
    data-trace-index=${marker.traceIndex}
    data-phase=${phase}
    ?disabled=${outside}
    title=${outside
      ? 'Outside recorded footage'
      : `Action clock window ${bounds[0].toFixed(1)}–${bounds[1].toFixed(1)} ms. The displayed frame may precede the action result.`}
    @click=${() => view.onMarkerSelect(marker, phase)}
  >
    ${phase} ${outside ? 'unrecorded' : formatEvidenceReviewVideoTime(seekMs / 1000)}
    ${frame
      ? html`<small
          >frame held
          ${formatEvidenceReviewVideoTime(frame[0] / 1000)}–${formatEvidenceReviewVideoTime(
            frame[1] / 1000,
          )}</small
        >`
      : nothing}
  </button>`;
}

function renderMarkerRow(view: StepTimelineView, marker: RecipeRecordingMarker) {
  return html`<div
    class="ml-marker ${marker.ok ? '' : 'failed'}"
    data-marker-trace-index=${marker.traceIndex}
  >
    <span
      >${stepLabel(marker)}<small
        >${marker.nodeId} ·
        ${marker.action}${marker.proves?.length ? ` · ${marker.proves.join(', ')}` : ''}</small
      ></span
    >
    ${(['start', 'end'] as const).map((phase) => renderMarkerPhase(view, marker, phase))}
  </div>`;
}

function renderMarkerGroup(view: StepTimelineView, group: EvidenceReviewTimelineGroup) {
  const expanded = view.groupOpen.get(group.id) ?? group.defaultOpen;
  return html`<details
    class="ml-marker-group ${group.failed ? 'failed' : ''}"
    ?open=${expanded}
    @toggle=${(event: Event) => {
      if (event.currentTarget instanceof HTMLDetailsElement)
        view.onGroupToggle(group, event.currentTarget);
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
          view.onGroupSelect(group);
        }}
      >
        ${group.summary}
      </button>
      <small>${expanded ? 'Hide nodes' : 'Show nodes'}</small>
    </summary>
    <div class="ml-marker-list">
      ${group.markers.map((marker) => renderMarkerRow(view, marker))}
    </div>
  </details>`;
}

export function renderStepTimeline(view: StepTimelineView) {
  const { model, timing, mediaDurationMs } = view;
  const groups = model?.timelineGroups(timing.videoPath, undefined, mediaDurationMs) ?? [];
  const uncertainty = timing.clock.latestZeroUnixMs - timing.clock.earliestZeroUnixMs;
  return html`<details class="ml-video-markers" data-testid="video-markers" open>
    <summary>Timeline (${groups.length} groups)</summary>
    ${groups.map((group) => renderMarkerGroup(view, group))}
    <details class="ml-timing-info">
      <summary>Timing details</summary>
      <p class="ml-count">
        ${timing.framesMs.length} decoded frames · clock calibration window
        ${Math.ceil(uncertainty)} ms. Frame hold intervals describe visual sampling, separately from
        clock precision.
      </p>
    </details>
  </details>`;
}

const ok = unsafeCSS(colors.statusOk);
const fail = unsafeCSS('var(--color-status-fail, #ff4444)');

export const mediaLightboxStepStyles = css`
  /* Centring would push a tall picture out of the top, where no scrolling reaches it. The picture's
     own max-height leaves room for the header, the controls with the bookmarks, and the filmstrip. */
  .ml-backdrop:not(.maximized) .ml-body:has(.ml-video-shell) {
    align-items: flex-start;
  }
  .ml-video-stage {
    position: relative;
  }
  .ml-subtitle {
    position: absolute;
    bottom: 10px;
    left: 50%;
    transform: translateX(-50%);
    box-sizing: border-box;
    width: max-content;
    max-width: calc(100% - 16px);
    padding: 6px 10px;
    border-left: 3px solid ${ok};
    border-radius: ${unsafeCSS(radii.sm)};
    background: rgba(0, 0, 0, 0.82);
    color: #fff;
    font-size: 13px;
    line-height: 1.35;
    overflow-wrap: anywhere;
    pointer-events: none;
  }
  .ml-subtitle strong {
    color: ${ok};
    white-space: nowrap;
  }
  .ml-subtitle small {
    opacity: 0.75;
    white-space: nowrap;
  }
  .ml-subtitle.failed {
    border-left-color: ${fail};
  }
  .ml-subtitle.failed strong {
    color: ${fail};
  }
  .ml-scrub-track {
    flex-direction: column;
  }
  .ml-bookmarks {
    position: relative;
    width: 100%;
    height: 18px;
  }
  /* The range thumb is 16px wide, so its centre travels 8px in from each end. */
  .ml-bookmark {
    position: absolute;
    top: 0;
    left: calc(8px + (100% - 16px) * var(--at));
    width: 11px;
    height: 100%;
    padding: 0;
    border: 0;
    transform: translateX(-50%);
    background: linear-gradient(${ok}, ${ok}) center / 3px 100% no-repeat;
    opacity: 0.65;
    cursor: pointer;
  }
  .ml-bookmark.failed {
    z-index: 1;
    background-image: linear-gradient(${fail}, ${fail});
    opacity: 1;
  }
  .ml-bookmark:hover,
  .ml-bookmark.active {
    z-index: 2;
    background-size: 5px 100%;
    opacity: 1;
  }
  .ml-step-picker {
    display: flex;
    flex: 1 0 100%;
    flex-direction: column;
    gap: 4px;
  }
  .ml-step-picker .ml-btn {
    text-align: left;
    white-space: normal;
  }
  .ml-step-picker .failed {
    border-color: ${fail};
  }
  @media (max-width: 640px) {
    /* The header scrolls away, so the picture, its subtitle and the bookmarks fit one screen. */
    .ml-backdrop:not(.maximized) .ml-modal:has(.ml-video-shell) {
      display: block;
      overflow-y: auto;
    }
    .ml-backdrop:not(.maximized) .ml-video-shell .ml-video {
      max-height: 50vh;
    }
    .ml-scrub-track {
      flex: 1 0 100%;
      min-width: 0;
    }
  }
`;
