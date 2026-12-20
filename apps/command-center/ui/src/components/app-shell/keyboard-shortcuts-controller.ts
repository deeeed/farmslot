// Page-wide keyboard shortcuts: input focus, `g` navigation and the shortcuts reference.
import {
  focusPrimaryInput,
  focusSessionSearch,
  focusWhenReady,
  isModalShown,
  leaveInput,
  shortcutFocus,
} from '../../utils/keyboard-focus.js';
import {
  type GlobalShortcutAction,
  stepGlobalShortcut,
} from '../../utils/keyboard-shortcuts-model.js';
import { isShellRouteEnabled } from '../app-shell-nav-model.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';

import type { AppShellHost } from './types.js';

type Navigate = (path: string) => void;

/** Some dialogs of the shell do not mark themselves modal, so ask the shell about its own. */
function isDialogOpen(host: AppShellHost): boolean {
  return (
    host.shortcutsOpen ||
    host.commandPaletteOpen ||
    host.quickActionsOpen ||
    host.versionDetailsOpen ||
    host.pairingOpen ||
    host.whatsNewOpen ||
    isModalShown()
  );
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
    case 'start-chord':
      return true;
    case 'none':
      return false;
  }
}

/** The shell's shortcut listener. It answers whether the key press was a shortcut of its own. */
export function createShortcutHandler(
  host: AppShellHost,
  navigate: Navigate,
): (event: KeyboardEvent) => boolean {
  let chordStartedAt: number | null = null;
  return (event) => {
    const step = stepGlobalShortcut(chordStartedAt, event, shortcutFocus(event), performance.now());
    chordStartedAt = step.chordStartedAt;
    const { action } = step;
    if (action.kind === 'none' || isDialogOpen(host)) {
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
