import type { AppShellHost } from './types.js';

/**
 * Account overlays are fixed beside the sidebar. The sidebar keeps its saved width when the
 * window narrows, so CSS caps the offset and width to the viewport: the overlay stays on screen
 * with no resize listener.
 */
export function accountOverlayInset(
  host: Pick<AppShellHost, '_sidebarExpanded' | '_sidebarWidth'>,
  minWidth: number,
): string {
  const offset = host._sidebarExpanded ? host._sidebarWidth + 8 : 56;
  const left = `max(8px, min(${offset}px, calc(100vw - ${minWidth + 8}px)))`;
  return `left: ${left}; max-width: calc(100vw - ${left} - 8px); min-width: min(${minWidth}px, calc(100vw - 16px));`;
}
