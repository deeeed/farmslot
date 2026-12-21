/** Width and collapse rules for the `#sessions` left rail. Pure, so tests need no DOM. */

export const RAIL_DEFAULT_WIDTH = 336;
export const RAIL_MIN_WIDTH = 220;
export const RAIL_MAX_WIDTH = 560;
/** The terminal stage always keeps at least this much room beside the rail. */
export const RAIL_STAGE_MIN_WIDTH = 360;
export const RAIL_KEY_STEP = 16;

/**
 * The rail stacks above the panes once its container cannot hold the narrowest rail beside a
 * minimum-width stage: on a phone, or on a laptop with a wide side nav open.
 */
export function railStacked(containerWidth: number): boolean {
  return containerWidth < RAIL_MIN_WIDTH + RAIL_STAGE_MIN_WIDTH;
}

export interface RailPrefs {
  width: number;
  collapsed: boolean;
}

export const DEFAULT_RAIL_PREFS: RailPrefs = { width: RAIL_DEFAULT_WIDTH, collapsed: false };

/** Upper bound for the rail on a viewport this wide, never below the minimum. */
export function railMaxWidth(viewportWidth: number): number {
  return Math.max(RAIL_MIN_WIDTH, Math.min(RAIL_MAX_WIDTH, viewportWidth - RAIL_STAGE_MIN_WIDTH));
}

export function clampRailWidth(width: number, viewportWidth: number): number {
  if (!Number.isFinite(width)) return RAIL_DEFAULT_WIDTH;
  return Math.round(Math.min(railMaxWidth(viewportWidth), Math.max(RAIL_MIN_WIDTH, width)));
}

/** Width after dragging the splitter `deltaX` pixels from where the drag began. */
export function dragRailWidth(startWidth: number, deltaX: number, viewportWidth: number): number {
  return clampRailWidth(startWidth + deltaX, viewportWidth);
}

/**
 * Splitter keyboard model (WAI-ARIA window splitter): arrows step, Home/End jump to the bounds,
 * Enter resets. Other keys return `undefined` so the caller leaves them alone.
 */
export function railWidthForKey(
  key: string,
  width: number,
  viewportWidth: number,
  shift = false,
): number | undefined {
  const step = shift ? RAIL_KEY_STEP * 4 : RAIL_KEY_STEP;
  switch (key) {
    case 'ArrowLeft':
      return clampRailWidth(width - step, viewportWidth);
    case 'ArrowRight':
      return clampRailWidth(width + step, viewportWidth);
    case 'Home':
      return RAIL_MIN_WIDTH;
    case 'End':
      return railMaxWidth(viewportWidth);
    case 'Enter':
      return clampRailWidth(RAIL_DEFAULT_WIDTH, viewportWidth);
    default:
      return undefined;
  }
}

/** Reads stored prefs defensively: anything malformed falls back to the defaults. */
export function parseRailPrefs(raw: string | null): RailPrefs {
  if (!raw) return DEFAULT_RAIL_PREFS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt preference only resets the rail; the defaults are always safe.
    return DEFAULT_RAIL_PREFS;
  }
  if (!parsed || typeof parsed !== 'object') return DEFAULT_RAIL_PREFS;
  const width = 'width' in parsed && typeof parsed.width === 'number' ? parsed.width : NaN;
  const collapsed = 'collapsed' in parsed && parsed.collapsed === true;
  return {
    width: Number.isFinite(width)
      ? Math.min(RAIL_MAX_WIDTH, Math.max(RAIL_MIN_WIDTH, Math.round(width)))
      : RAIL_DEFAULT_WIDTH,
    collapsed,
  };
}

export function serializeRailPrefs(prefs: RailPrefs): string {
  return JSON.stringify({ width: Math.round(prefs.width), collapsed: prefs.collapsed });
}
