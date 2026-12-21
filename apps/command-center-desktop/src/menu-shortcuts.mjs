// Menu accelerators that follow the keyboard shortcuts the operator chose in Command Center.

/** Channel a menu item uses to ask the page to run a shortcut of its own. */
export const SHORTCUT_CHANNEL = 'desktop:shortcut';
export const SHORTCUT_ACTIONS = ['toggle-sidebar'];

/** Registry action → its menu item's default chord. `Mod` is Cmd on a Mac and Ctrl elsewhere. */
export const DEFAULT_MENU_SHORTCUTS = Object.freeze({
  'find.open': 'Mod+F',
  'find.next': 'Mod+G',
  'find.previous': 'Mod+Shift+G',
  'global.toggleSidebar': 'Mod+B',
  'nav.back': 'Mod+[',
  'nav.forward': 'Mod+]',
});

const CHORD = /^(?:(?:Mod|Ctrl|Alt|Shift)\+){1,4}[^\s+]{1,10}$/;
const KEY_NAMES = { Escape: 'Esc', Enter: 'Return' };

/** Electron's accelerator for a chord such as `Mod+Shift+B`. */
export function menuAccelerator(chord) {
  const parts = chord.split('+');
  const key = parts.pop();
  const modifiers = parts.map((part) => (part === 'Mod' ? 'CmdOrCtrl' : part));
  return [...modifiers, KEY_NAMES[key] ?? key].join('+');
}

/**
 * The page's chords for the menu items it knows, each checked: an unknown item or an unreadable
 * chord keeps its default. An empty chord leaves the item without a key.
 */
export function parseMenuShortcuts(value) {
  const chosen = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return chosen;
  for (const id of Object.keys(DEFAULT_MENU_SHORTCUTS)) {
    const chord = Object.hasOwn(value, id) ? value[id] : undefined;
    if (chord === '' || (typeof chord === 'string' && CHORD.test(chord))) chosen[id] = chord;
  }
  return chosen;
}

/** Accelerator of each menu item: the page's chord, else the default. Undefined leaves no key. */
export function menuAccelerators(chosen = {}) {
  return Object.fromEntries(
    Object.entries(DEFAULT_MENU_SHORTCUTS).map(([id, chord]) => {
      const current = Object.hasOwn(chosen, id) ? chosen[id] : chord;
      return [id, current ? menuAccelerator(current) : undefined];
    }),
  );
}

/** Sends a menu item's shortcut to the page in `browserWindow`, if it is still open. */
export function sendShortcut(browserWindow, action) {
  const contents = browserWindow?.webContents;
  if (!contents || contents.isDestroyed?.()) return false;
  contents.send(SHORTCUT_CHANNEL, action);
  return true;
}
