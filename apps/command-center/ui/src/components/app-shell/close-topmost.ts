// Cmd+W and Option+W: one press closes the one layer on top, a dialog before a drawer before a pane.
import { whileClosingLayer } from '../../utils/closing-layer.js';
import { composedParent, deepQueryAll, isShown } from '../../utils/keyboard-focus.js';

import { setCopilotOverlayOpen } from './copilot-controller.js';
import { closeShellDialog } from './shell-dialogs.js';
import type { AppShellHost } from './types.js';

const DIALOGS = '[aria-modal="true"], dialog[open], [role="alertdialog"]';
/** Panels that are not modal: over the page, or a list opened inside a dialog. */
const POPOVERS = [
  '[role="dialog"]:not([aria-modal])',
  '[role="listbox"]:not(#cc-command-palette-listbox)',
  '.fa-account-menu[open]',
  '.dispatch-guide--popover[open]',
  '.base-dropdown-input',
  '.panel[aria-label="Notifications"]',
  'preview-fullscreen-frame[fullscreen]',
  '.ml-backdrop',
].join(', ');
/** The button that closes a layer which has no Escape of its own, or asks for a decision. */
const LAYER_CLOSE = '[data-layer-close], .context-popover-close, .ftp-close';
const DRAWER_CLOSE = [
  '[data-testid="quick-shell-close"]',
  '[data-testid="work-inspector-close"]',
  '[data-testid="native-live-plan-close"]',
  '[data-testid="native-artifacts-close"]',
  '[data-testid="session-peek-close"]',
].join(', ');
/** An open drop tool, or the review notes with their Inspect copy and layout list. */
const DROP_TOOLS = '[data-testid="drop-tool"], [data-testid="dn-annotate"][aria-pressed="true"]';

/** Most layers close on Escape, so they are asked in the way their own code handles. */
function sendEscape(target: Element): void {
  whileClosingLayer(() =>
    target.dispatchEvent(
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

function closeLayer(layer: HTMLElement): void {
  const button = layer.querySelector<HTMLElement>(LAYER_CLOSE);
  if (button) button.click();
  else if (layer instanceof HTMLDetailsElement) layer.open = false;
  else if (layer instanceof HTMLDialogElement && layer.matches(':modal')) {
    // As the browser does on Escape: a dialog may refuse, or close itself in its own way.
    if (layer.dispatchEvent(new Event('cancel', { cancelable: true }))) layer.close();
  } else {
    // The message box answers the keys of its slash command list.
    const box =
      layer.matches('.slash-menu') &&
      layer.parentElement?.querySelector('[data-testid="native-message"]');
    sendEscape(box || layer);
  }
}

function isInside(element: Element, ancestor: Element): boolean {
  for (let node = composedParent(element); node; node = composedParent(node)) {
    if (node === ancestor) return true;
  }
  return false;
}

function lastShown(selector: string, root?: ParentNode): HTMLElement | undefined {
  return deepQueryAll(selector, root).filter(isShown).at(-1);
}

/** Whether `lower` is drawn under `upper` where they overlap. */
function covers(upper: Element, lower: Element): boolean {
  const [a, b] = [upper.getBoundingClientRect(), lower.getBoundingClientRect()];
  const [left, right] = [Math.max(a.left, b.left), Math.min(a.right, b.right)];
  const [top, bottom] = [Math.max(a.top, b.top), Math.min(a.bottom, b.bottom)];
  if (left >= right || top >= bottom) return false;
  const [x, y] = [(left + right) / 2, (top + bottom) / 2];
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit !== null && (hit === upper || isInside(hit, upper));
}

/** The popover to close first: one of the pane in use before another pane's, then the one on top. */
function topPopover(from: readonly EventTarget[]): HTMLElement | undefined {
  const shown = deepQueryAll(POPOVERS).filter(isShown);
  const near = shown.filter((each) => !isInPane(each) || isInActivePane(each, from));
  return (near.length ? near : shown).reduce<HTMLElement | undefined>(
    (top, each) => (top && covers(top, each) ? top : each),
    undefined,
  );
}

function closeOverlay(host: AppShellHost, from: readonly EventTarget[]): boolean {
  const dialogs = deepQueryAll(DIALOGS).filter(isShown);
  // The browser's top layer covers everything else, the find bar included.
  const modal = dialogs.filter((dialog) => dialog.matches(':modal')).at(-1);
  const find = document.querySelector('page-find-overlay');
  if (!modal && find?.isOpen) {
    find.close();
    return true;
  }
  const dialog = modal ?? dialogs.at(-1);
  // A list opened inside a dialog is over it.
  const inner =
    dialog &&
    deepQueryAll(POPOVERS)
      .filter((each) => isShown(each) && isInside(each, dialog))
      .at(-1);
  if (!modal && !inner && closeShellDialog(host)) return true;
  const layer = inner ?? dialog ?? topPopover(from);
  if (layer) closeLayer(layer);
  return Boolean(layer);
}

function isInPane(element: Element): boolean {
  for (let node = composedParent(element); node; node = composedParent(node)) {
    if (node.matches('[data-pane-focused], native-session-view')) return true;
  }
  return false;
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
  const workbench =
    deepQueryAll('slot-view').find(isShown)?._workbench ??
    // In the Sessions grid the key closes the pane instead.
    (host.route === 'native'
      ? deepQueryAll('native-session-view').find(isShown)?.workbench
      : undefined);
  if (!workbench?.isOpen) return false;
  workbench.setPosition('closed');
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
  return closeOverlay(host, from) || closeDrawer(host, from) || closePane(host, navigate);
}
