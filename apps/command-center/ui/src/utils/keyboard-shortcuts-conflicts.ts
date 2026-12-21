// What Settings warns about a chord: another action holding it, or a key the browser, the desktop
// app or a terminal keeps for itself.
import { formatChord, normalizeChord, parseChord } from './keyboard-chord.js';
import {
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  type ShortcutBindings,
} from './keyboard-shortcuts-registry.js';

/** The action other than `id` that already answers to `chord`, if any. */
export function shortcutConflict(
  id: string,
  chord: string,
  bindings: ShortcutBindings,
  mac: boolean,
): ShortcutAction | null {
  const wanted = normalizeChord(chord, mac);
  if (!wanted) return null;
  return (
    SHORTCUT_ACTIONS.find(
      (action) =>
        action.id !== id &&
        (action.customizable ? (bindings.get(action.id) ?? []) : action.defaults).some(
          (held) => normalizeChord(held, mac) === wanted,
        ),
    ) ?? null
  );
}

/** Every pair of actions that answer to one chord, as `[holder, other, chord]`. */
export function shortcutConflicts(
  bindings: ShortcutBindings,
  mac: boolean,
): [ShortcutAction, ShortcutAction, string][] {
  const holders = new Map<string, ShortcutAction>();
  const found: [ShortcutAction, ShortcutAction, string][] = [];
  for (const action of SHORTCUT_ACTIONS) {
    const chords = action.customizable ? (bindings.get(action.id) ?? []) : action.defaults;
    for (const text of chords) {
      const chord = normalizeChord(text, mac);
      if (!chord) continue;
      const holder = holders.get(chord);
      if (holder) found.push([holder, action, chord]);
      else holders.set(chord, action);
    }
  }
  return found;
}

/**
 * Why a chord may not reach the page: the browser and the desktop app keep Cmd+W, Cmd+Q, Cmd+T and
 * Cmd+N, Ctrl+C copies and interrupts, and a terminal keeps Ctrl+B for tmux. Null when none applies.
 */
export function reservedShortcutWarning(text: string, mac: boolean): string | null {
  const chord = parseChord(normalizeChord(text, mac) ?? '');
  if (!chord) return 'Not a key combination this app can record.';
  const plain = !chord.alt && !chord.shift;
  const label = formatChord(text, mac);
  if (chord.mod && plain && ['W', 'Q', 'T', 'N'].includes(chord.key))
    return `${label} closes or opens windows and tabs; the browser keeps it.`;
  const control = mac ? chord.ctrl && !chord.mod : chord.mod;
  if (control && plain && chord.key === 'C')
    return `${label} copies, and interrupts the program in a terminal.`;
  if (control && plain && chord.key === 'B')
    return `In a terminal, ${label} stays the tmux prefix and never reaches this shortcut.`;
  return null;
}

/** A chord Settings may save: Cmd, Ctrl or Alt, so it never types text. */
export function isRecordableChord(text: string): boolean {
  const chord = parseChord(text);
  return Boolean(chord && (chord.mod || chord.ctrl || chord.alt));
}

/** Whether an action matches a search: by its name, group, or a key it answers to. */
export function matchesShortcutSearch(
  action: ShortcutAction,
  keys: readonly string[],
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [action.label, action.group, ...keys].some((text) => text.toLowerCase().includes(needle));
}
