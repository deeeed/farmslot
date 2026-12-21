// What Settings warns about a chord: another action holding it, or a key the browser, the desktop
// app or a terminal keeps for itself.
import { formatChord, normalizeChord, parseChord } from './keyboard-chord.js';
import {
  onPlatform,
  resolveShortcutBindings,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  type ShortcutBindings,
} from './keyboard-shortcuts-registry.js';

/** Every pair of actions that answer to one chord, as `[holder, other, chord]`. */
export function shortcutConflicts(
  bindings: ShortcutBindings,
  mac: boolean,
): [ShortcutAction, ShortcutAction, string][] {
  const holders = new Map<string, ShortcutAction>();
  const found: [ShortcutAction, ShortcutAction, string][] = [];
  for (const action of SHORTCUT_ACTIONS.filter((entry) => onPlatform(entry, mac))) {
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
 * Why overrides cannot be saved: `id` shares a chord with another action, here or on the other
 * platform. Overrides follow the operator to every client, and off a Mac a Control chord is `Mod`.
 */
export function overrideConflict(
  id: string,
  overrides: Readonly<Record<string, string>>,
  mac: boolean,
): string | null {
  for (const platform of [mac, !mac]) {
    const clash = shortcutConflicts(resolveShortcutBindings(overrides, platform), platform).find(
      ([holder, other]) => holder.id === id || other.id === id,
    );
    if (!clash) continue;
    const [holder, other, chord] = clash;
    const where = platform === mac ? '' : platform ? ' on a Mac' : ' off a Mac';
    const taken = holder.id === id ? other : holder;
    return `${formatChord(chord, platform)} is already ${taken.label}${where}. Rebind that one first.`;
  }
  return null;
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
