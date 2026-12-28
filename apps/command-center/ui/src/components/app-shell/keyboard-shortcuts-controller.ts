// Page-wide keyboard shortcuts: input focus, find, `g` navigation and the shortcuts reference.
import { SUBSCRIPTIONS_ROUTE } from '@farmslot/protocol';

import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import {
  deepActiveElement,
  findSearchTarget,
  focusPrimaryInput,
  focusSessionSearch,
  focusSessionsRailSearch,
  focusWhenReady,
  isModalShown,
  leaveInput,
  shortcutFocus,
} from '../../utils/keyboard-focus.js';
import { liveShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';
import {
  type FindShortcut,
  type GlobalShortcutAction,
  isCloseLayerKey,
  stepFindShortcut,
  stepGlobalShortcut,
} from '../../utils/keyboard-shortcuts-model.js';
import { hashRoute, hashWithoutPrefix } from '../../utils/url-state.js';
import { isShellRouteEnabled } from '../app-shell-nav-model.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';

import { isCommandBarOpen, openFrontDoor } from './front-door.js';
import type { AppShellHost } from './types.js';

type Navigate = (path: string) => void;

/** The New Session launcher, as the Co-Pilot drawer's Customize link opens it. */
const NEW_SESSION_PATH = 'sessions?view=new&transport=native';

/** Some dialogs of the shell do not mark themselves modal, so ask the shell about its own. */
function isShellDialogOpen(host: AppShellHost): boolean {
  return (
    host.shortcutsOpen ||
    host.commandPaletteOpen ||
    host.quickActionsOpen ||
    host.versionDetailsOpen ||
    host.pairingOpen ||
    host.whatsNewOpen
  );
}

function isDialogOpen(host: AppShellHost): boolean {
  return isShellDialogOpen(host) || isModalShown();
}

/** The find bar, loaded on first use. The shell renders its tag on every screen. */
async function findOverlay(): Promise<HTMLElementTagNameMap['page-find-overlay'] | null> {
  await import('../shared/page-find-overlay.js');
  return document.querySelector('page-find-overlay');
}

/**
 * Cmd+F focuses the dialog's, drawer's or page's search box, opening a collapsed Sessions rail to
 * reach it. Pressed again there, or where there is none, it opens the find bar. Cmd+G and
 * Cmd+Shift+G step through the bar's matches. False when the key stays the browser's.
 */
export function runFindShortcut(host: AppShellHost, find: FindShortcut): boolean {
  const overlay = document.querySelector('page-find-overlay');
  if (find !== 'open') {
    void findOverlay().then((bar) => bar?.step(find === 'next' ? 1 : -1));
    return true;
  }
  if (overlay?.isOpen) {
    void overlay.show();
    return true;
  }
  const target = findSearchTarget(isShellDialogOpen(host));
  switch (target.kind) {
    case 'none':
      return false;
    case 'expand-rail':
      target.toggle.click();
      focusWhenReady(focusSessionsRailSearch);
      return true;
    case 'search':
      if (deepActiveElement() !== target.input) {
        target.input.focus();
        if (target.input instanceof HTMLInputElement) target.input.select();
        return true;
      }
      // A modal `<dialog>` makes the rest of the page inert, the find bar included: the dialog
      // keeps the keyboard, and the browser's own find, if any, takes the key. The bar opens over
      // other dialogs and gives the keyboard back to their search box when it closes.
      if (target.topLayer) return false;
      break;
    case 'page':
      break;
  }
  void findOverlay().then((bar) => bar?.show());
  return true;
}

/** Where the Subscriptions key was pressed, so pressing it again there goes back. */
let subscriptionsReturn = '';

function toggleSubscriptions(navigate: Navigate): void {
  if (hashRoute() === SUBSCRIPTIONS_ROUTE) {
    navigate(subscriptionsReturn || 'config');
    return;
  }
  subscriptionsReturn = hashWithoutPrefix();
  navigate(SUBSCRIPTIONS_ROUTE);
}

function runShortcut(
  host: AppShellHost,
  action: GlobalShortcutAction,
  event: KeyboardEvent,
  navigate: Navigate,
): boolean {
  switch (action.kind) {
    case 'focus-input':
      return focusPrimaryInput(event.composedPath());
    case 'leave-input':
      leaveInput(event.composedPath());
      return true;
    case 'navigate':
      if (!isShellRouteEnabled(action.route, host.featureFlags)) return false;
      navigate(action.route);
      return true;
    case 'show-shortcuts':
      host.shortcutsOpen = true;
      return true;
    case 'toggle-sidebar':
      host.toggleSidebar();
      return true;
    case 'new-session':
      navigate(NEW_SESSION_PATH);
      return true;
    case 'toggle-subscriptions':
      toggleSubscriptions(navigate);
      return true;
    case 'front-door':
      openFrontDoor(action.surface);
      return true;
    case 'start-chord':
      return true;
    case 'none':
      return false;
  }
}

/** Whether the keyboard is in a one-line box of a dialog or the find bar, such as the palette's. */
function isOverlayField(event: KeyboardEvent): boolean {
  const path = event.composedPath();
  const overlay = '[aria-modal="true"], dialog[open], page-find-overlay';
  return (
    path[0] instanceof Element &&
    path[0].matches('input, [data-overlay-field]') &&
    path.some((node) => node instanceof Element && node.matches(overlay))
  );
}

/** The shell's shortcut listener. It answers whether the key press was a shortcut of its own. */
export function createShortcutHandler(
  host: AppShellHost,
  navigate: Navigate,
): (event: KeyboardEvent) => boolean {
  let chordStartedAt: number | null = null;
  let closeTopmost: typeof import('./close-topmost.js').closeTopmostClosable | undefined;
  const loadClose = async () => {
    ({ closeTopmostClosable: closeTopmost } = await import('./close-topmost.js'));
  };
  void loadClose();
  return (event) => {
    const bindings = liveShortcutBindings();
    const focus = shortcutFocus(event);
    const closes = isCloseLayerKey(
      event,
      { ...focus, overlayField: focus.editable && event.altKey && isOverlayField(event) },
      APPLE_PLATFORM,
      bindings,
    );
    if (closes && host.shownWorkspaceAccess !== 'none') {
      chordStartedAt = null;
      // Also with nothing left to close, and while held: the key must not go on to close the window.
      event.preventDefault();
      if (event.repeat) return true;
      // Before the code is there a press closes nothing: later, another layer could be on top.
      if (closeTopmost) closeTopmost(host, event.composedPath(), navigate);
      else void loadClose();
      return true;
    }
    const find = stepFindShortcut(event, focus, APPLE_PLATFORM, bindings);
    if (find) {
      chordStartedAt = null;
      const ran = runFindShortcut(host, find);
      if (ran) event.preventDefault();
      return ran;
    }
    const step = stepGlobalShortcut(
      chordStartedAt,
      event,
      focus,
      performance.now(),
      APPLE_PLATFORM,
      bindings,
    );
    chordStartedAt = step.chordStartedAt;
    const { action } = step;
    // The Command Bar is itself a dialog, and its own keys close it or switch what it shows.
    const switchesBar = action.kind === 'front-door' && isCommandBarOpen();
    if (action.kind === 'none' || (!switchesBar && isDialogOpen(host))) {
      if (action.kind === 'start-chord') chordStartedAt = null;
      return false;
    }
    // Someone with chats only has no other pages and no shortcuts reference, but has a message box.
    const movesFocus = action.kind === 'focus-input' || action.kind === 'leave-input';
    if (host.shownWorkspaceAccess !== 'farm' && !movesFocus) return false;
    const ran = runShortcut(host, action, event, navigate);
    if (ran) event.preventDefault();
    // Shift+Escape must not go on to close the Co-Pilot drawer when there was nothing to focus.
    return ran || event.key === 'Escape';
  };
}

/** Runs a Command Palette choice that needs the palette gone first, opening Sessions if needed. */
export function runKeyboardPaletteAction(
  host: AppShellHost,
  actionId: CommandPaletteItem['actionId'],
  navigate: Navigate,
): boolean {
  if (actionId === 'show-shortcuts') {
    host.shortcutsOpen = true;
    return true;
  }
  if (actionId !== 'focus-input' && actionId !== 'focus-session-search') return false;
  const focus = actionId === 'focus-input' ? () => focusPrimaryInput() : focusSessionSearch;
  void host.updateComplete.then(() => {
    if (focus() || host.route === 'terminal') return;
    navigate('sessions');
    focusWhenReady(focus);
  });
  return true;
}
