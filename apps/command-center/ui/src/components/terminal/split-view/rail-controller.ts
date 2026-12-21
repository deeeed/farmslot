// Pointer, keyboard and button handlers for the `#sessions` rail splitter and collapse toggle.
import { saveTerminalSessionsRail } from '../../../utils/terminal-split-storage.js';

import {
  clampRailWidth,
  dragRailWidth,
  RAIL_DEFAULT_WIDTH,
  railMaxWidth,
  railWidthForKey,
} from './rail-layout.js';
import type { TerminalSplitViewHost } from './types.js';

type RailHost = Pick<TerminalSplitViewHost, '_railWidth' | '_railCollapsed'>;

/** Viewport width, or unbounded where there is no window (unit tests). */
export function railViewportWidth(): number {
  return typeof innerWidth === 'number' ? innerWidth : Number.POSITIVE_INFINITY;
}

/** The width the rail renders at: the stored width clamped to the current viewport. */
export function renderedRailWidth(host: RailHost): number {
  return clampRailWidth(host._railWidth, railViewportWidth());
}

export function currentRailMaxWidth(): number {
  return railMaxWidth(railViewportWidth());
}

function persist(host: RailHost): void {
  saveTerminalSessionsRail({ width: host._railWidth, collapsed: host._railCollapsed });
}

export function setRailWidth(host: RailHost, width: number): void {
  host._railWidth = clampRailWidth(width, railViewportWidth());
  persist(host);
}

export function setRailCollapsed(host: RailHost, collapsed: boolean): void {
  host._railCollapsed = collapsed;
  persist(host);
}

export function resetRailWidth(host: RailHost): void {
  setRailWidth(host, RAIL_DEFAULT_WIDTH);
}

export function handleRailSplitterKey(
  host: RailHost,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
): void {
  const next = railWidthForKey(
    event.key,
    renderedRailWidth(host),
    railViewportWidth(),
    event.shiftKey,
  );
  if (next === undefined) return;
  event.preventDefault();
  setRailWidth(host, next);
}

/**
 * Drags the splitter. Moves only the shell's `--rail-w` while the pointer moves, so nothing
 * re-renders per frame, then commits and persists the width once on release.
 */
export function startRailDrag(host: RailHost, event: PointerEvent): void {
  const handle = event.currentTarget;
  if (event.button !== 0 || !(handle instanceof HTMLElement)) return;
  const shell = handle.closest<HTMLElement>('.sessions-shell');
  if (!shell) return;
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = renderedRailWidth(host);
  let width = startWidth;
  handle.setPointerCapture(event.pointerId);
  shell.dataset.railDragging = 'true';
  const move = (moveEvent: PointerEvent) => {
    width = dragRailWidth(startWidth, moveEvent.clientX - startX, railViewportWidth());
    shell.style.setProperty('--rail-w', `${width}px`);
    handle.setAttribute('aria-valuenow', String(width));
  };
  const end = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    handle.removeEventListener('lostpointercapture', end);
    delete shell.dataset.railDragging;
    if (width !== startWidth) setRailWidth(host, width);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('lostpointercapture', end);
}
