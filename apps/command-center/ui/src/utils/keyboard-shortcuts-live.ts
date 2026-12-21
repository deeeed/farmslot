// The keyboard shortcuts in force, read on every key press. The operator-prefs connection
// (`keyboard-shortcuts-store.ts`) feeds it; until then, and where there is none, the defaults hold.
import { APPLE_PLATFORM, formatChordHint } from './keyboard-chord.js';
import { resolveShortcutBindings, type ShortcutBindings } from './keyboard-shortcuts-registry.js';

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

/** The key an action answers to now, as a tooltip hint such as `⌘K`; empty when it has none. */
export function shortcutHint(id: string): string {
  const chord = current.get(id)?.[0];
  return chord ? formatChordHint(chord, APPLE_PLATFORM) : '';
}
