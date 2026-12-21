// The desktop app's menus: their Find and Toggle Sidebar items run here, and their keys follow the
// shortcuts the operator chose.
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import { deepActiveElement } from '../../utils/keyboard-focus.js';
import type { ShortcutBindings } from '../../utils/keyboard-shortcuts-registry.js';
import {
  liveShortcutBindings,
  subscribeShortcutBindings,
} from '../../utils/keyboard-shortcuts-store.js';

import { runFindShortcut } from './keyboard-shortcuts-controller.js';
import type { AppShellHost } from './types.js';

/** Registry actions the desktop menus carry a key for. */
export const DESKTOP_MENU_SHORTCUT_IDS = [
  'find.open',
  'find.next',
  'find.previous',
  'global.toggleSidebar',
  'nav.back',
  'nav.forward',
] as const;

/** Each menu item's chord: the first one its action answers to, or none. */
export function desktopMenuShortcuts(bindings: ShortcutBindings): Record<string, string> {
  return Object.fromEntries(
    DESKTOP_MENU_SHORTCUT_IDS.map((id) => [id, bindings.get(id)?.[0] ?? '']),
  );
}

export function connectDesktopMenu(host: AppShellHost): () => void {
  const bridge = window.farmslotDesktop;
  if (!bridge) return () => {};
  const stopFind = bridge.onFind?.((find) => runFindShortcut(host, find));
  const stopShortcut = bridge.onShortcut?.(() => {
    // Off a Mac the item's key is Ctrl+B, which a focused terminal keeps as the tmux prefix.
    if (!APPLE_PLATFORM && deepActiveElement()?.closest('.xterm')) return;
    host.toggleSidebar();
  });
  // A desktop app older than this has no such channel, and its menus keep their default keys.
  // The app rebuilds its menu only when a chord changed.
  const publish = () =>
    void bridge.setMenuShortcuts?.(desktopMenuShortcuts(liveShortcutBindings()));
  const stopBindings = subscribeShortcutBindings(publish);
  publish();
  return () => {
    stopFind?.();
    stopShortcut?.();
    stopBindings();
  };
}
