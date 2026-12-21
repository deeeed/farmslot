// The keyboard shortcuts in force: registry defaults plus the operator's overrides, which the
// gateway keeps per identity so Web and Desktop share them.
import { APPLE_PLATFORM } from './keyboard-chord.js';
import {
  resolveShortcutBindings,
  shortcutAction,
  type ShortcutBindings,
} from './keyboard-shortcuts-registry.js';
import { readOperatorPrefs, saveOperatorPrefs, subscribeOperatorPrefs } from './operator-prefs.js';

let cached: ShortcutBindings | null = null;
let watching = false;

/** The operator's saved overrides: action id → chord. */
export function shortcutOverrides(): Readonly<Record<string, string>> {
  return readOperatorPrefs()['ui.keyboardShortcuts'];
}

/** Bindings in force. Read on every key press, so resolved once per change of the overrides. */
export function liveShortcutBindings(): ShortcutBindings {
  if (!watching && typeof window !== 'undefined') {
    watching = true;
    subscribeOperatorPrefs(() => {
      cached = null;
    });
  }
  cached ??= resolveShortcutBindings(shortcutOverrides(), APPLE_PLATFORM);
  return cached;
}

/** Rebinds `id` to `chord`, or back to its defaults when `chord` is null. */
export async function saveShortcutOverride(id: string, chord: string | null): Promise<void> {
  if (!shortcutAction(id)?.customizable) throw new Error(`${id} cannot be rebound`);
  const next = { ...shortcutOverrides() };
  if (chord) next[id] = chord;
  else delete next[id];
  await saveOperatorPrefs({ 'ui.keyboardShortcuts': next });
}

export async function resetAllShortcuts(): Promise<void> {
  await saveOperatorPrefs({ 'ui.keyboardShortcuts': {} });
}

/** Calls `listener` when the bindings may have changed, in this tab, another, or another client. */
export const subscribeShortcutBindings = subscribeOperatorPrefs;
