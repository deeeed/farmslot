import { APPLE_PLATFORM, type ChordKeyEvent } from '../../utils/keyboard-chord.js';
import {
  DEFAULT_SHORTCUT_BINDINGS,
  matchesShortcut,
  type ShortcutBindings,
  type ShortcutFocus,
} from '../../utils/keyboard-shortcuts-registry.js';

export type PaletteShortcutEvent = ChordKeyEvent;

const ANYWHERE: ShortcutFocus = { editable: false, terminal: false };

/**
 * Cmd+K on a Mac, Ctrl+K elsewhere, unless the operator rebound it. It opens from text fields, and
 * from a terminal only with Cmd on a Mac.
 */
export function isCommandPaletteShortcutKey(
  event: PaletteShortcutEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
  focus: ShortcutFocus = ANYWHERE,
): boolean {
  return matchesShortcut(event, 'global.commandPalette', bindings, focus, mac);
}

/** Cmd+J on a Mac, Ctrl+J elsewhere, unless the operator rebound it; focus rules as the palette's. */
export function isCopilotOverlayShortcutKey(
  event: PaletteShortcutEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
  focus: ShortcutFocus = ANYWHERE,
): boolean {
  return matchesShortcut(event, 'global.copilot', bindings, focus, mac);
}
