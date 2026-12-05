export const COMPACT_HEADER_HEIGHT = 44;
export const DEFAULT_COLLAPSE_DISTANCE = 48;
export const COMPACT_TITLE_REVEAL_START = 20;
export const COMPACT_TITLE_REVEAL_END = DEFAULT_COLLAPSE_DISTANCE;
export const LARGE_TITLE_FADE_START = 0;
export const LARGE_TITLE_FADE_END = 36;
export const SUB_BAR_TOP_RESET_THRESHOLD = 4;

export function clampValue(value: number, min: number, max: number): number {
  'worklet';
  if (!Number.isFinite(value)) return min;
  if (max <= min) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function computeHeaderCollapseProgress(
  scrollY: number,
  start = 0,
  end = DEFAULT_COLLAPSE_DISTANCE,
): number {
  'worklet';
  if (!Number.isFinite(scrollY)) return 0;
  const span = end - start;
  if (!Number.isFinite(span) || span <= 0) {
    return scrollY >= end ? 1 : 0;
  }
  return clampValue((scrollY - start) / span, 0, 1);
}

export function computeSubBarOffsetDelta(params: {
  currentOffset: number;
  prevScrollY: number;
  nextScrollY: number;
  subBarHeight: number;
  resetThreshold?: number;
}): number {
  'worklet';
  const { currentOffset, prevScrollY, nextScrollY, subBarHeight } = params;
  const resetThreshold = params.resetThreshold ?? SUB_BAR_TOP_RESET_THRESHOLD;
  if (!Number.isFinite(subBarHeight) || subBarHeight <= 0) return 0;
  if (!Number.isFinite(nextScrollY) || nextScrollY <= resetThreshold) return 0;
  const safePrev = Number.isFinite(prevScrollY) ? Math.max(0, prevScrollY) : 0;
  const safeCurrent = clampValue(currentOffset, 0, subBarHeight);
  const delta = nextScrollY - safePrev;
  return clampValue(safeCurrent + delta, 0, subBarHeight);
}

export function resolveFilterPillLabel(
  activeCount: number,
  options?: { compact?: boolean },
): string {
  const count = Number.isFinite(activeCount) ? Math.max(0, Math.floor(activeCount)) : 0;
  if (count === 0) return 'Edit filters';
  return options?.compact ? `${count}` : `${count} active`;
}
