import type { EvidenceReviewClip } from './evidence-review-model.js';

/** Seconds a player may sit before `startSec` without being pulled back (keyframe slack). */
const CLIP_START_TOLERANCE_SEC = 0.05;
/** Players can report a final EOF position a hair below the duration-clamped end. */
const CLIP_END_TOLERANCE_SEC = 0.01;

/** The confined playback window of one recorded AC sub-clip, in player seconds. */
export interface EvidenceClipWindow {
  startSec: number;
  endSec: number;
  cueSec: number;
  /** `41.2s-48.0s`, or `41.2s` for a single moment. */
  label: string;
  /** False for a single moment (`endMs <= startMs` or missing): show the cued frame only. */
  playable: boolean;
}

type ClipTimes = Partial<Pick<EvidenceReviewClip, 'startMs' | 'endMs' | 'momentMs'>>;

function finite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function seconds(value: number): string {
  return `${value.toFixed(1)}s`;
}

/**
 * The window both review clients confine inline sub-clip playback to. A known media duration
 * clamps the end; a missing or inverted end collapses the clip to one non-playable moment.
 */
export function evidenceClipWindow(
  clip: ClipTimes | null | undefined,
  durationSec?: number,
): EvidenceClipWindow | null {
  if (!clip || !finite(clip.startMs)) return null;
  const limit = finite(durationSec) && durationSec > 0 ? durationSec : Infinity;
  const startSec = Math.min(Math.max(0, clip.startMs / 1000), limit);
  const rawEnd = finite(clip.endMs) && clip.endMs > clip.startMs ? clip.endMs / 1000 : startSec;
  const endSec = Math.max(startSec, Math.min(rawEnd, limit));
  const moment = finite(clip.momentMs) ? clip.momentMs / 1000 : startSec;
  const cueSec = Math.min(Math.max(moment, startSec), endSec);
  const playable = endSec > startSec;
  const label =
    playable && seconds(startSec) !== seconds(endSec)
      ? `${seconds(startSec)}-${seconds(endSec)}`
      : seconds(startSec);
  return { startSec, endSec, cueSec, label, playable };
}

/** What a player must do to stay inside its clip window at `currentSec`. */
export type EvidenceClipConfinement =
  | { action: 'none' }
  /** Before the window: move to its start and keep the current play state. */
  | { action: 'seek'; toSec: number }
  /** At or past the end: pause and re-cue to the start. */
  | { action: 'stop'; toSec: number };

export function confineEvidenceClipTime(
  window: EvidenceClipWindow,
  currentSec: number,
): EvidenceClipConfinement {
  if (!window.playable) {
    return Math.abs(currentSec - window.cueSec) > CLIP_START_TOLERANCE_SEC
      ? { action: 'stop', toSec: window.cueSec }
      : { action: 'none' };
  }
  if (!Number.isFinite(currentSec) || currentSec < window.startSec - CLIP_START_TOLERANCE_SEC)
    return { action: 'seek', toSec: window.startSec };
  const endTolerance = Math.min(CLIP_END_TOLERANCE_SEC, (window.endSec - window.startSec) / 2);
  if (currentSec >= window.endSec - endTolerance) return { action: 'stop', toSec: window.startSec };
  return { action: 'none' };
}

/** Where Play resumes: in place inside the window, otherwise from the start. */
export function evidenceClipPlayFromSec(window: EvidenceClipWindow, currentSec: number): number {
  return confineEvidenceClipTime(window, currentSec).action === 'none'
    ? currentSec
    : window.startSec;
}

/** Where a displayed clip sits in a selection's clips (same recording and step), or -1. */
export function evidenceClipIndex(
  clips: readonly Pick<EvidenceReviewClip, 'videoDigest' | 'traceIndex' | 'videoPath'>[],
  clip: Pick<EvidenceReviewClip, 'videoDigest' | 'traceIndex' | 'videoPath'>,
): number {
  return clips.findIndex(
    (entry) =>
      entry.videoDigest === clip.videoDigest &&
      entry.traceIndex === clip.traceIndex &&
      entry.videoPath === clip.videoPath,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `AC-1: text`, without repeating an id the claim text already starts with. */
export function evidenceClaimHeading(claim: { id: string; text: string }): string {
  const text = claim.text.trim();
  const prefix = new RegExp(`^${escapeRegExp(claim.id.trim())}\\s*:\\s*`, 'i');
  const body = text.replace(prefix, '').trim();
  return body ? `${claim.id}: ${body}` : claim.id;
}

/**
 * The clip an AC card previews inline instead of empty Before/After slots: only when the row has
 * neither selected capture but does carry a recorded sub-clip.
 */
export function evidenceInlineClipForRow<Clip>(row: {
  selectedBefore?: unknown;
  selectedAfter?: unknown;
  primaryClip?: Clip | null;
  claim: { clips: readonly Clip[] };
}): Clip | undefined {
  if (row.selectedBefore || row.selectedAfter) return undefined;
  return row.primaryClip ?? row.claim.clips[0];
}
