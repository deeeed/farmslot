// Cmd+W and Option+W: one press closes the one layer on top, a dialog before a drawer before a pane.
import { composedParent, deepQueryAll, isShown } from '../../utils/keyboard-focus.js';

import { setCopilotOverlayOpen } from './copilot-controller.js';
import { closeShellDialog, whileClosingLayer } from './shell-dialogs.js';
import type { AppShellHost } from './types.js';

const DIALOGS = '[aria-modal="true"], dialog[open]';
/** Panels over the page that are not modal. Each one closes on Escape, or has the button below. */
const POPOVERS = [
  '[role="dialog"]:not([aria-modal])',
  '.compact-details-menu[open]',
  '[data-testid="sleek-select-popover"]',
  'farm-notification-tray-popover',
  'preview-fullscreen-frame[fullscreen]',
  '.ml-backdrop',
].join(', ');
const POPOVER_CLOSE = '.context-popover-close';
const DRAWER_CLOSE = [
  '[data-testid="work-inspector-close"]',
  '[data-testid="native-live-plan-close"]',
  '[data-testid="native-artifacts-close"]',
].join(', ');
/** An open drop tool, or the review notes with their Inspect copy and layout list. */
const DROP_TOOLS = '[data-testid="drop-tool"], [data-testid="dn-annotate"][aria-pressed="true"]';

/** Every layer already closes on Escape, so it is asked in the way its own code handles. */
function sendEscape(layer: Element): void {
  whileClosingLayer(() =>
    layer.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    ),
  );
}

function lastShown(selector: string, root?: ParentNode): HTMLElement | undefined {
  return deepQueryAll(selector, root).filter(isShown).at(-1);
}

function closeOverlay(host: AppShellHost): boolean {
  const dialogs = deepQueryAll(DIALOGS).filter(isShown);
  // The browser's top layer covers everything else, the find bar included.
  const modal = dialogs.filter((dialog) => dialog.matches(':modal')).at(-1);
  if (modal instanceof HTMLDialogElement) {
    // As the browser does on Escape: a dialog may refuse, or close itself in its own way.
    if (modal.dispatchEvent(new Event('cancel', { cancelable: true }))) modal.close();
    return true;
  }
  const find = document.querySelector('page-find-overlay');
  if (find?.isOpen) {
    find.close();
    return true;
  }
  if (closeShellDialog(host)) return true;
  const layer = dialogs.at(-1) ?? lastShown(POPOVERS);
  if (!layer) return false;
  const button = layer.querySelector<HTMLElement>(POPOVER_CLOSE);
  if (button) button.click();
  else sendEscape(layer);
  return true;
}

/** Whether `element` sits in the split pane or chat the operator is working in. */
function isInActivePane(element: Element, from: readonly EventTarget[]): boolean {
  for (let node = composedParent(element); node; node = composedParent(node)) {
    if (node.matches('[data-pane-focused="true"]')) return true;
    if (node.matches('native-session-view') && from.includes(node)) return true;
  }
  return false;
}

function closeDrawer(host: AppShellHost, from: readonly EventTarget[]): boolean {
  const copilot = document.querySelector('.fa-copilot-overlay-drawer');
  if (copilot) {
    // The Co-Pilot chat's own drawers open over it.
    const inner = lastShown(DRAWER_CLOSE, copilot);
    if (inner) inner.click();
    else setCopilotOverlayOpen(host, false);
    return true;
  }
  const buttons = deepQueryAll(DRAWER_CLOSE).filter(isShown);
  const button = buttons.filter((each) => isInActivePane(each, from)).at(-1) ?? buttons.at(-1);
  if (button) {
    button.click();
    return true;
  }
  const dropTool = lastShown(DROP_TOOLS);
  if (dropTool) {
    sendEscape(dropTool);
    return true;
  }
  const slot = deepQueryAll('slot-view').find(isShown);
  if (!slot?._sidebarOpen) return false;
  slot._toggleSidebar();
  return true;
}

/** The New Session launcher takes the grid's place, so leaving it shows the grid again. */
function closePane(host: AppShellHost, navigate: (path: string) => void): boolean {
  if (host.route !== 'terminal') return false;
  if (host.terminalLaunchParam) {
    navigate('sessions');
    return true;
  }
  return deepQueryAll('terminal-split-view').find(isShown)?.closeActivePane() ?? false;
}

/**
 * Closes the topmost layer and nothing else: a dialog or popover, then a drawer, then the active
 * pane of the Sessions grid, whose session keeps running. False when nothing was open.
 */
export function closeTopmostClosable(
  host: AppShellHost,
  from: readonly EventTarget[],
  navigate: (path: string) => void,
): boolean {
  return closeOverlay(host) || closeDrawer(host, from) || closePane(host, navigate);
}
