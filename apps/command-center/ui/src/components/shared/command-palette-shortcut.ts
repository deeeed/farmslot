import { APPLE_PLATFORM, type ChordKeyEvent } from '../../utils/keyboard-chord.js';
import {
  DEFAULT_SHORTCUT_BINDINGS,
  matchesShortcut,
  type ShortcutBindings,
} from '../../utils/keyboard-shortcuts-registry.js';

export type PaletteShortcutEvent = ChordKeyEvent;

/** The shell's own panels open from any field, so focus never stops them. */
const ANYWHERE = { editable: false, terminal: false };

/** Cmd+K on a Mac, Ctrl+K elsewhere, unless the operator rebound it. */
export function isCommandPaletteShortcutKey(
  event: PaletteShortcutEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): boolean {
  return matchesShortcut(event, 'global.commandPalette', bindings, ANYWHERE, mac);
}

/** Cmd+J on a Mac, Ctrl+J elsewhere, unless the operator rebound it. */
export function isCopilotOverlayShortcutKey(
  event: PaletteShortcutEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): boolean {
  return matchesShortcut(event, 'global.copilot', bindings, ANYWHERE, mac);
}
