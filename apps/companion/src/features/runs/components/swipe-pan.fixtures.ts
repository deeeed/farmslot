import type { SwipeGestureOffsets } from './swipe-to-archive-model';

export interface PanPoint {
  x: number;
  y: number;
}

/** Travel since the pan activated, and since the finger touched down. */
export interface PanMove {
  translationX: number;
  travelX: number;
}

/**
 * What the native pan recognizer does with a touch path: fail offsets are checked before the
 * active offsets on every move, and translation restarts at zero when the pan activates.
 */
export function recognizePan(
  offsets: Partial<SwipeGestureOffsets>,
  path: readonly PanPoint[],
): { state: 'failed' | 'waiting' } | { state: 'active'; moves: PanMove[] } {
  const [failStart, failEnd] = offsets.failOffsetY ?? [-Infinity, Infinity];
  const [activeStart, activeEnd] = offsets.activeOffsetX ?? [-Infinity, Infinity];
  for (const [index, { x, y }] of path.entries()) {
    if (y < failStart || y > failEnd) return { state: 'failed' };
    if (x < activeStart || x > activeEnd) {
      const moves = path
        .slice(index)
        .map((point) => ({ translationX: point.x - x, travelX: point.x }));
      return { state: 'active', moves };
    }
  }
  return { state: 'waiting' };
}

/** A straight drag from the touch point, reported every few points like a real finger. */
export function straightDrag(x: number, y: number, steps = 40): PanPoint[] {
  return Array.from({ length: steps }, (_, index) => ({
    x: (x * (index + 1)) / steps,
    y: (y * (index + 1)) / steps,
  }));
}
