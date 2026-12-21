// What the shortcuts reference (`?`) lists: the registry, with the keys in force right now.
import { formatChord } from '../../utils/keyboard-chord.js';
import {
  onPlatform,
  SHORTCUT_ACTIONS,
  SHORTCUT_GROUP_IDS,
  SHORTCUT_GROUP_TITLES,
  type ShortcutAction,
  type ShortcutBindings,
  type ShortcutGroupId,
} from '../../utils/keyboard-shortcuts-registry.js';

export interface ShortcutEntry {
  id: string;
  /** Alternatives, each a chord such as `Cmd+Shift+B`, or two keys in a row such as `g s`. */
  keys: readonly string[];
  description: string;
}

export interface ShortcutGroup {
  id: ShortcutGroupId;
  title: string;
  entries: readonly ShortcutEntry[];
}

/** An action's keys as this platform shows them: its fixed keys, then its chords in force. */
export function shortcutKeys(
  action: ShortcutAction,
  bindings: ShortcutBindings,
  mac: boolean,
): string[] {
  const chords = action.customizable ? (bindings.get(action.id) ?? []) : action.defaults;
  return [...(action.keys ?? []), ...chords.map((chord) => formatChord(chord, mac))];
}

export function shortcutGroups(bindings: ShortcutBindings, mac: boolean): ShortcutGroup[] {
  return SHORTCUT_GROUP_IDS.map((id) => ({
    id,
    title: SHORTCUT_GROUP_TITLES[id],
    entries: SHORTCUT_ACTIONS.filter(
      (action) => action.group === id && onPlatform(action, mac),
    ).map((action) => ({
      id: action.id,
      keys: shortcutKeys(action, bindings, mac),
      description: action.label,
    })),
  }));
}
