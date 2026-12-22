import { isDesktopClient } from '../desktop-connection.js';

const APP_DISPLAY_MODES = ['standalone', 'minimal-ui', 'window-controls-overlay'];

/**
 * Whether Command Center has a window of its own: the desktop app or an installed web app. There
 * Cmd+1 and Cmd+W reach the page; a browser tab keeps them for its tabs.
 */
export function isAppWindow(): boolean {
  if (isDesktopClient()) return true;
  if (typeof matchMedia !== 'function') return false;
  return APP_DISPLAY_MODES.some((mode) => matchMedia(`(display-mode: ${mode})`).matches);
}
