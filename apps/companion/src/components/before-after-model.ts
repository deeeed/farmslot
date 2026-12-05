import type { ArtifactMediaType } from '../lib/artifact-url';

export type CompareSide = 'before' | 'after';
export type BeforeAfterCompareMode = 'swipe' | 'wipe' | 'blink';

export const WIPE_DEFAULT_RATIO = 0.5;
export const WIPE_MIDPOINT = 0.5;

export function supportsInteractiveImageCompare(
  beforeType: ArtifactMediaType,
  afterType: ArtifactMediaType,
): boolean {
  return beforeType === 'image' && afterType === 'image';
}

export function resolveCompareMode(
  requested: BeforeAfterCompareMode,
  isImagePair: boolean,
): BeforeAfterCompareMode {
  return isImagePair ? requested : 'swipe';
}

export function clampWipeRatio(ratio: number): number {
  'worklet';
  if (!Number.isFinite(ratio)) return WIPE_DEFAULT_RATIO;
  if (ratio <= 0) return 0;
  if (ratio >= 1) return 1;
  return ratio;
}

export function wipeRatioFromOffset(x: number, width: number): number {
  'worklet';
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(x)) {
    return WIPE_DEFAULT_RATIO;
  }
  return clampWipeRatio(x / width);
}

/**
 * Returns true when a continuous drag crosses the midpoint (default 0.5)
 * from strictly one side to or past the other side.
 */
export function crossedWipeMidpoint(
  previousRatio: number,
  nextRatio: number,
  midpoint = WIPE_MIDPOINT,
): boolean {
  'worklet';
  if (!Number.isFinite(previousRatio) || !Number.isFinite(nextRatio)) return false;
  return (
    (previousRatio < midpoint && nextRatio >= midpoint) ||
    (previousRatio > midpoint && nextRatio <= midpoint)
  );
}

export function toggleBlinkSide(side: CompareSide): CompareSide {
  return side === 'before' ? 'after' : 'before';
}

/**
 * Chooses which side an "Annotate & Steer" action targets based on the active
 * compare mode: in wipe mode, whichever side occupies more of the viewport
 * (defaulting to 'after' at an even 50/50 split); otherwise the active side.
 */
export function resolveAnnotatableSide(
  mode: BeforeAfterCompareMode,
  activeSide: CompareSide,
  wipeRatio: number,
): CompareSide {
  if (mode === 'wipe') {
    const ratio = clampWipeRatio(wipeRatio);
    return ratio > WIPE_MIDPOINT ? 'before' : 'after';
  }
  return activeSide;
}

export function formatWipePercentage(ratio: number): string {
  return `${Math.round(clampWipeRatio(ratio) * 100)}%`;
}
