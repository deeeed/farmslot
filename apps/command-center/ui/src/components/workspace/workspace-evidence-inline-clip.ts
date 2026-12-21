import { html, nothing, type TemplateResult } from 'lit';

import {
  confineEvidenceClipTime,
  evidenceClipPlayFromSec,
  type EvidenceClipWindow,
  evidenceClipWindow,
  type EvidenceReviewClip,
} from '@farmslot/adapter-sdk/evidence';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import { gatewayVideoSrc } from '../shared/gateway-media-src.js';

export interface InlineEvidenceClipInput {
  claimId: string;
  clip: EvidenceReviewClip;
  /** Gateway artifact URL of the clip's original recording. */
  url: string;
  openFullscreen(): void;
}

type ClipPlayer = Pick<HTMLVideoElement, 'currentTime' | 'duration' | 'pause'>;

function videoWindow(video: ClipPlayer, clip: EvidenceReviewClip): EvidenceClipWindow | null {
  return evidenceClipWindow(clip, Number.isFinite(video.duration) ? video.duration : undefined);
}

/** Keep the player inside `[startMs, endMs]`: early positions jump to the start, the end pauses and re-cues. */
export function confineInlineClipVideo(video: ClipPlayer, clip: EvidenceReviewClip): void {
  const window = videoWindow(video, clip);
  if (!window) return;
  const step = confineEvidenceClipTime(window, video.currentTime);
  if (step.action === 'none') return;
  if (step.action === 'stop') video.pause();
  video.currentTime = step.toSec;
}

function clipVideo(event: Event): HTMLVideoElement | null {
  return (event.currentTarget as HTMLElement)
    .closest('[data-inline-clip]')
    ?.querySelector('video') as HTMLVideoElement | null;
}

function playClip(video: HTMLVideoElement, clip: EvidenceReviewClip, fromStart: boolean): void {
  const window = videoWindow(video, clip);
  if (!window?.playable) return;
  const from = fromStart ? window.startSec : evidenceClipPlayFromSec(window, video.currentTime);
  if (from !== video.currentTime) video.currentTime = from;
  void video.play().catch((error: unknown) => {
    // A confinement pause aborts a pending play and blocked autoplay leaves the player paused;
    // the Play/Pause label already reflects both. Anything else is a real playback failure.
    if (!(error instanceof DOMException) || !['AbortError', 'NotAllowedError'].includes(error.name))
      console.error('Could not play the AC clip inline.', error);
  });
}

function syncToggle(event: Event): void {
  const video = event.currentTarget as HTMLVideoElement;
  const toggle = video.closest('[data-inline-clip]')?.querySelector('[data-clip-toggle]');
  if (toggle) toggle.textContent = video.paused ? 'Play clip' : 'Pause clip';
}

/** One AC's recorded sub-clip, played inline and confined to its window. */
export function renderInlineEvidenceClip(input: InlineEvidenceClipInput): TemplateResult {
  const { clip } = input;
  const window = evidenceClipWindow(clip);
  return html`<div
    data-inline-clip=${input.claimId}
    data-testid="evidence-inline-clip"
    style="margin-top:8px;display:flex;flex-direction:column;gap:6px;"
  >
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <strong>AC proof · recorded clip</strong>
      <span
        data-clip-range
        style="font-family:${fonts.mono};font-size:11px;color:${colors.accent};border:1px solid ${colors.accent};border-radius:999px;padding:1px 8px;"
        >${window?.label ?? ''}</span
      >
      <span style="color:${colors.textSecondary};font-size:12px;overflow-wrap:anywhere;"
        >${clip.caption}</span
      >
    </div>
    <video
      src=${gatewayVideoSrc(input.url)}
      muted
      controls
      playsinline
      preload="metadata"
      aria-label=${`Recorded clip for ${input.claimId}`}
      style="width:100%;height:230px;object-fit:contain;background:${colors.bgBase};border:1px solid ${colors.bgCardHover};border-radius:${radii.sm};"
      @loadedmetadata=${(event: Event) => {
        const video = event.currentTarget as HTMLVideoElement;
        const loaded = videoWindow(video, clip);
        if (loaded) video.currentTime = loaded.cueSec;
      }}
      @timeupdate=${(event: Event) =>
        confineInlineClipVideo(event.currentTarget as HTMLVideoElement, clip)}
      @seeking=${(event: Event) =>
        confineInlineClipVideo(event.currentTarget as HTMLVideoElement, clip)}
      @play=${(event: Event) => {
        const video = event.currentTarget as HTMLVideoElement;
        const playing = videoWindow(video, clip);
        if (!playing?.playable) video.pause();
        else {
          const from = evidenceClipPlayFromSec(playing, video.currentTime);
          if (from !== video.currentTime) video.currentTime = from;
        }
        syncToggle(event);
      }}
      @pause=${syncToggle}
    ></video>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      ${window?.playable
        ? html`<button
              type="button"
              data-clip-toggle
              @click=${(event: Event) => {
                const video = clipVideo(event);
                if (!video) return;
                if (video.paused) playClip(video, clip, false);
                else video.pause();
              }}
            >
              Play clip</button
            ><button
              type="button"
              data-clip-replay
              @click=${(event: Event) => {
                const video = clipVideo(event);
                if (video) playClip(video, clip, true);
              }}
            >
              Replay clip
            </button>`
        : nothing}
      <button
        type="button"
        data-clip-fullscreen
        aria-label=${`Open fullscreen proof for ${input.claimId}`}
        @click=${() => input.openFullscreen()}
      >
        Fullscreen
      </button>
    </div>
  </div>`;
}
