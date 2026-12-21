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

type RailHost = Pick<TerminalSplitViewHost, '_railWidth' | '_railCollapsed' | '_railBoundsWidth'>;

/** The width the rail renders at: the stored width clamped to the Sessions container. */
export function renderedRailWidth(host: RailHost): number {
  return clampRailWidth(host._railWidth, host._railBoundsWidth);
}

export function currentRailMaxWidth(host: RailHost): number {
  return railMaxWidth(host._railBoundsWidth);
}

function persist(host: RailHost): void {
  saveTerminalSessionsRail({ width: host._railWidth, collapsed: host._railCollapsed });
}

export function setRailWidth(host: RailHost, width: number): void {
  host._railWidth = clampRailWidth(width, host._railBoundsWidth);
  persist(host);
}

/** Each host's drag in progress; cancelling drops it and leaves the width where it started. */
const activeDrags = new WeakMap<RailHost, () => void>();

/** Collapsing or leaving the page removes the splitter, whose capture may then never end. */
export function cancelRailDrag(host: RailHost): void {
  activeDrags.get(host)?.();
}

export function setRailCollapsed(host: RailHost, collapsed: boolean): void {
  cancelRailDrag(host);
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
    host._railBoundsWidth,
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
  // One drag at a time: a second finger on the splitter neither restarts nor ends the first.
  if (!shell || shell.dataset.railDragging) return;
  event.preventDefault();
  const { pointerId } = event;
  const startX = event.clientX;
  const startWidth = renderedRailWidth(host);
  let width = startWidth;
  handle.setPointerCapture(pointerId);
  shell.dataset.railDragging = 'true';
  const move = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    width = dragRailWidth(startWidth, moveEvent.clientX - startX, host._railBoundsWidth);
    shell.style.setProperty('--rail-w', `${width}px`);
    handle.setAttribute('aria-valuenow', String(width));
  };
  const stop = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    handle.removeEventListener('lostpointercapture', end);
    delete shell.dataset.railDragging;
    activeDrags.delete(host);
  };
  const end = (endEvent: PointerEvent) => {
    if (endEvent.pointerId !== pointerId) return;
    stop();
    if (width !== startWidth) setRailWidth(host, width);
  };
  activeDrags.set(host, () => {
    stop();
    shell.style.setProperty('--rail-w', `${startWidth}px`);
  });
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('lostpointercapture', end);
}
