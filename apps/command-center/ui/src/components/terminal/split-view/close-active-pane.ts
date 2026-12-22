import { buildSplitViewPanes } from './grid-renderers.js';
import { closeNativePane, closeUnmountedPane } from './pane-actions-controller.js';
import { resolveFocusedPane } from './pane-order.js';
import { isOnSessionsRoute } from './selectors.js';
import { splitPaneKey } from './session-identity.js';
import type { TerminalSplitViewHost } from './types.js';

/** Takes the active pane off the grid. Its session keeps running and the other panes stay. */
export function closeActivePane(host: TerminalSplitViewHost): boolean {
  if (!isOnSessionsRoute()) return false;
  const { panes } = buildSplitViewPanes(host);
  const keys = panes.map(splitPaneKey);
  const expanded = keys.find((key) => key === host._expandedPane) ?? null;
  const active = resolveFocusedPane(keys, host._focusedPane, expanded);
  const pane = panes.find((candidate) => splitPaneKey(candidate) === active);
  if (!pane) return false;
  if (pane.type === 'native') closeNativePane(host, pane.ref);
  else closeUnmountedPane(host, pane);
  return true;
}
