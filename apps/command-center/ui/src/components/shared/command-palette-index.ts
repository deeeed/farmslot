/**
 * Clamp an active selection index into `[0, count - 1]`, or `-1` when the list is empty.
 * Ensures keyboard execution (`Enter`) always targets the exact visually highlighted row
 * even when live updates shrink the result list.
 */
export function clampPaletteActiveIndex(count: number, current: number): number {
  if (count <= 0) return -1;
  if (!Number.isFinite(current) || current < 0) return 0;
  if (current >= count) return count - 1;
  return Math.floor(current);
}

/**
 * Wrap-around keyboard index stepping for ↑ / ↓ navigation in the Command Palette.
 */
export function stepPaletteIndex(count: number, current: number, delta: number): number {
  if (count <= 0) return -1;
  const normalizedCurrent = current >= 0 && current < count ? current : delta >= 0 ? -1 : 0;
  return (((normalizedCurrent + delta) % count) + count) % count;
}
