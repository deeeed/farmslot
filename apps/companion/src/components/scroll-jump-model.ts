export const SCROLL_JUMP_TOP_THRESHOLD = 320;
export const SCROLL_JUMP_BOTTOM_THRESHOLD = 320;
export const SCROLL_JUMP_MIN_SCROLLABLE_RANGE = 480;

/**
 * Returns true when a list has scrolled far enough past the top that a 1-tap
 * jump-to-top pill should appear.
 */
export function shouldShowScrollTop(
  offsetY: number,
  threshold = SCROLL_JUMP_TOP_THRESHOLD,
): boolean {
  'worklet';
  if (!Number.isFinite(offsetY)) return false;
  const safeThreshold =
    Number.isFinite(threshold) && threshold >= 0 ? threshold : SCROLL_JUMP_TOP_THRESHOLD;
  return offsetY > safeThreshold;
}

/**
 * Returns true when a list is meaningfully tall (`contentHeight - viewportHeight >= 480`)
 * and the reader is still more than `threshold` points away from the bottom.
 */
export function shouldShowScrollBottom(
  offsetY: number,
  contentHeight: number,
  viewportHeight: number,
  threshold = SCROLL_JUMP_BOTTOM_THRESHOLD,
): boolean {
  'worklet';
  if (
    !Number.isFinite(contentHeight) ||
    !Number.isFinite(viewportHeight) ||
    contentHeight <= 0 ||
    viewportHeight <= 0
  ) {
    return false;
  }
  const scrollableRange = contentHeight - viewportHeight;
  if (scrollableRange < SCROLL_JUMP_MIN_SCROLLABLE_RANGE) return false;
  const safeOffset = Number.isFinite(offsetY) ? Math.max(0, offsetY) : 0;
  const safeThreshold =
    Number.isFinite(threshold) && threshold >= 0 ? threshold : SCROLL_JUMP_BOTTOM_THRESHOLD;
  return scrollableRange - safeOffset > safeThreshold;
}
