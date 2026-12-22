// The keyboard shortcuts in force, read on every key press. The operator-prefs connection
// (`keyboard-shortcuts-store.ts`) feeds it; until then, and where there is none, the defaults hold.
import { isAppWindow } from './app-window.js';
import { APPLE_PLATFORM, formatChordHint, parseChord } from './keyboard-chord.js';
import {
  onPlatform,
  resolveShortcutBindings,
  shortcutAction,
  type ShortcutBindings,
  shownChord,
} from './keyboard-shortcuts-registry.js';

let current: ShortcutBindings = resolveShortcutBindings({}, APPLE_PLATFORM);
const listeners = new Set<() => void>();

export function liveShortcutBindings(): ShortcutBindings {
  return current;
}

/** Replaces the bindings in force, then tells every subscriber. */
export function setLiveShortcutBindings(bindings: ShortcutBindings): void {
  current = bindings;
  for (const listener of listeners) listener();
}

/** Calls `listener` after the bindings in force changed. */
export function subscribeShortcutBindings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The chord to show for an action in this window, if it exists on this platform. */
export function shortcutChord(id: string): string | undefined {
  const action = shortcutAction(id);
  if (!action || !onPlatform(action, APPLE_PLATFORM)) return undefined;
  return shownChord(current.get(id) ?? [], isAppWindow());
}

/** The key an action answers to now, as a tooltip hint such as `⌘K`; empty when it has none. */
export function shortcutHint(id: string): string {
  const chord = shortcutChord(id);
  return chord ? formatChordHint(chord, APPLE_PLATFORM) : '';
}

/** Just the key of that chord, such as `K`, for a compact badge. */
export function shortcutKeyName(id: string): string {
  return parseChord(shortcutChord(id) ?? '')?.key ?? '';
}
