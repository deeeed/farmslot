// The operator's keyboard shortcut overrides, which the gateway keeps per identity so Web and
// Desktop share them. Feeds the bindings in force (`keyboard-shortcuts-live.ts`).
import { APPLE_PLATFORM } from './keyboard-chord.js';
import { overrideConflict } from './keyboard-shortcuts-conflicts.js';
import { setLiveShortcutBindings } from './keyboard-shortcuts-live.js';
import { effectiveShortcutBindings, shortcutAction } from './keyboard-shortcuts-registry.js';
import { readOperatorPrefs, saveOperatorPrefs, subscribeOperatorPrefs } from './operator-prefs.js';

/** The operator's saved overrides: action id → chord. */
export function shortcutOverrides(): Readonly<Record<string, string>> {
  return readOperatorPrefs()['ui.keyboardShortcuts'];
}

/**
 * Keeps the bindings in force equal to the overrides of the signed-in identity, as they change in
 * this tab, another, or another client. Resolved once per change, never per key press.
 */
export function connectShortcutPreferences(): () => void {
  let raw = '';
  const apply = () => {
    const overrides = shortcutOverrides();
    const next = JSON.stringify(overrides);
    if (next === raw) return;
    raw = next;
    setLiveShortcutBindings(effectiveShortcutBindings(overrides, APPLE_PLATFORM));
  };
  const stop = subscribeOperatorPrefs(apply);
  apply();
  return stop;
}

/** Edits run one at a time, so each starts from the overrides the one before it saved. */
let edits: Promise<void> = Promise.resolve();

function editOverrides(
  edit: (overrides: Record<string, string>) => Record<string, string>,
): Promise<void> {
  const run = edits.then(() =>
    saveOperatorPrefs({ 'ui.keyboardShortcuts': edit({ ...shortcutOverrides() }) }),
  );
  // The caller reports a failed edit; the queue only waits for it to settle.
  edits = Promise.allSettled([run]).then(() => undefined);
  return run;
}

/** Rebinds `id` to `chord`, or back to its defaults when `chord` is null. */
export function saveShortcutOverride(id: string, chord: string | null): Promise<void> {
  if (!shortcutAction(id)?.customizable)
    return Promise.reject(new Error(`${id} cannot be rebound`));
  return editOverrides((overrides) => {
    if (chord) overrides[id] = chord;
    else delete overrides[id];
    // Checked against the overrides this edit starts from, so two quick edits cannot both take a key.
    const conflict = overrideConflict(id, overrides, APPLE_PLATFORM);
    if (conflict) throw new Error(conflict);
    return overrides;
  });
}

export function resetAllShortcuts(): Promise<void> {
  return editOverrides(() => ({}));
}
