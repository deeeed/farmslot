export const COMPACT_HEADER_HEIGHT = 44;
export const DEFAULT_COLLAPSE_DISTANCE = 48;
export const COMPACT_TITLE_REVEAL_START = 20;
export const COMPACT_TITLE_REVEAL_END = DEFAULT_COLLAPSE_DISTANCE;
export const LARGE_TITLE_FADE_START = 0;
export const LARGE_TITLE_FADE_END = 36;
export const SUB_BAR_TOP_RESET_THRESHOLD = 4;
/** First-frame guess for the large title row until `onLayout` measures it. */
export const LARGE_TITLE_ESTIMATED_HEIGHT = 40;
export const SUB_BAR_SNAP_DURATION_MS = 180;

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
  /** Scroll distance the large title covers above the sub-bar; hiding starts past it. */
  scrollOrigin?: number;
  /** Search is focused or non-empty: the sub-bar stays fully open. */
  locked?: boolean;
}): number {
  'worklet';
  const { currentOffset, prevScrollY, nextScrollY, subBarHeight } = params;
  const resetThreshold = params.resetThreshold ?? SUB_BAR_TOP_RESET_THRESHOLD;
  const origin = Number.isFinite(params.scrollOrigin) ? Math.max(0, params.scrollOrigin ?? 0) : 0;
  if (params.locked) return 0;
  if (!Number.isFinite(subBarHeight) || subBarHeight <= 0) return 0;
  if (!Number.isFinite(nextScrollY) || nextScrollY - origin <= resetThreshold) return 0;
  const safePrev = Number.isFinite(prevScrollY) ? Math.max(origin, prevScrollY) : origin;
  const safeCurrent = clampValue(currentOffset, 0, subBarHeight);
  const delta = nextScrollY - safePrev;
  return clampValue(safeCurrent + delta, 0, subBarHeight);
}

/**
 * Where a partly hidden sub-bar settles once a drag or fling ends: fully open or fully hidden,
 * never in between. It only hides once the list has scrolled past its own resting slot, so
 * hiding never uncovers the blank spacer the sub-bar overlays.
 */
export function resolveSubBarSnapTarget(params: {
  offset: number;
  subBarHeight: number;
  scrollY: number;
  scrollOrigin: number;
  locked?: boolean;
}): number {
  'worklet';
  const { subBarHeight } = params;
  if (params.locked || !Number.isFinite(subBarHeight) || subBarHeight <= 0) return 0;
  const offset = clampValue(params.offset, 0, subBarHeight);
  const origin = Number.isFinite(params.scrollOrigin) ? Math.max(0, params.scrollOrigin) : 0;
  const pastSlot = Number.isFinite(params.scrollY) && params.scrollY - origin >= subBarHeight;
  return pastSlot && offset > subBarHeight / 2 ? subBarHeight : 0;
}

/**
 * Vertical position of the overlay sub-bar: it rides below the large title while the title is on
 * screen, pins under the compact bar once the title has scrolled away, then slides up by `offset`.
 */
export function computeSubBarTranslateY(params: {
  scrollY: number;
  titleHeight: number;
  offset: number;
  subBarHeight: number;
}): number {
  'worklet';
  const titleHeight = Number.isFinite(params.titleHeight) ? Math.max(0, params.titleHeight) : 0;
  const scrollY = Number.isFinite(params.scrollY) ? params.scrollY : 0;
  const pinned = Math.max(0, titleHeight - scrollY);
  return pinned - clampValue(params.offset, 0, params.subBarHeight);
}

/**
 * While a snap animation owns the offset, scroll events leave it alone (writing would cancel the
 * animation mid-fade) unless the list is back at its top, where the sub-bar must open.
 */
export function shouldScrollInterruptSnap(params: {
  nextScrollY: number;
  scrollOrigin: number;
  resetThreshold?: number;
}): boolean {
  'worklet';
  const resetThreshold = params.resetThreshold ?? SUB_BAR_TOP_RESET_THRESHOLD;
  const origin = Number.isFinite(params.scrollOrigin) ? Math.max(0, params.scrollOrigin) : 0;
  return !Number.isFinite(params.nextScrollY) || params.nextScrollY - origin <= resetThreshold;
}

/** No snap or reveal animation is in flight. */
export const NO_PENDING_SNAP = -1;

/**
 * Where the sub-bar should rest after its measured height changes. An animation in flight keeps
 * its direction (opening stays opening, closing retargets to the new height); otherwise a mostly
 * hidden bar stays hidden. It only hides once the list is past its new slot, and a lock opens it.
 */
export function reconcileSubBarOffset(params: {
  offset: number;
  previousHeight: number;
  nextHeight: number;
  scrollY: number;
  scrollOrigin: number;
  pendingTarget?: number;
  locked?: boolean;
}): number {
  'worklet';
  const { previousHeight, nextHeight } = params;
  if (params.locked || !Number.isFinite(nextHeight) || nextHeight <= 0) return 0;
  if (!Number.isFinite(previousHeight) || previousHeight <= 0) return 0;
  const pending = params.pendingTarget ?? NO_PENDING_SNAP;
  const wantsHidden =
    pending === NO_PENDING_SNAP
      ? clampValue(params.offset, 0, previousHeight) > previousHeight / 2
      : pending > 0;
  const origin = Number.isFinite(params.scrollOrigin) ? Math.max(0, params.scrollOrigin) : 0;
  const pastSlot = Number.isFinite(params.scrollY) && params.scrollY - origin >= nextHeight;
  return wantsHidden && pastSlot ? nextHeight : 0;
}

/** 0 when the sub-bar is fully open, 1 when fully hidden. */
export function computeSubBarHiddenProgress(offset: number, subBarHeight: number): number {
  'worklet';
  if (!Number.isFinite(subBarHeight) || subBarHeight <= 0) return 0;
  return clampValue(offset, 0, subBarHeight) / subBarHeight;
}

/** The search query is non-empty or its input has focus, so the sub-bar must stay open. */
export function isSubBarLockedOpen(params: {
  searchQuery?: string;
  searchFocused: boolean;
}): boolean {
  return params.searchFocused || (params.searchQuery ?? '').trim().length > 0;
}

export function resolveFilterPillLabel(
  activeCount: number,
  options?: { compact?: boolean },
): string {
  const count = Number.isFinite(activeCount) ? Math.max(0, Math.floor(activeCount)) : 0;
  if (count === 0) return 'Edit filters';
  return options?.compact ? `${count}` : `${count} active`;
}
