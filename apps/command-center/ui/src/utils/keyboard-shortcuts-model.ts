// Which shortcut a key press means. Pure: callers say where focus is, and act on the answer.

/** How long after `g` its second key still counts. */
export const CHORD_TIMEOUT_MS = 800;

/** Second key of a `g` chord, and the page it opens. */
export const CHORD_ROUTES = {
  s: 'sessions',
  f: 'fleet',
  d: 'decisions',
  p: 'prs',
  r: 'drops',
  c: 'copilot',
  ',': 'settings',
} as const;

export type ChordRoute = (typeof CHORD_ROUTES)[keyof typeof CHORD_ROUTES];

export interface ShortcutKeyEvent {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
}

export interface ShortcutFocus {
  /** Focus is in a text field or an editor. */
  editable: boolean;
  /** Focus is in an xterm, which owns every bare key. */
  terminal: boolean;
}

export type GlobalShortcutAction =
  | { kind: 'none' }
  | { kind: 'focus-input' }
  | { kind: 'leave-input' }
  | { kind: 'start-chord' }
  | { kind: 'navigate'; route: ChordRoute }
  | { kind: 'show-shortcuts' };

export interface GlobalShortcutStep {
  action: GlobalShortcutAction;
  /** When the pending `g` was pressed, or null when none is pending. */
  chordStartedAt: number | null;
}

const NONE = { kind: 'none' } as const;
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

function hasCommandModifier(event: ShortcutKeyEvent): boolean {
  return Boolean(event.metaKey || event.ctrlKey || event.altKey);
}

/** Shift+Escape moves between the active input and the page around it, from anywhere. */
export function isInputToggleKey(event: ShortcutKeyEvent): boolean {
  return event.key === 'Escape' && Boolean(event.shiftKey) && !hasCommandModifier(event);
}

/** Cmd+Shift+L or Ctrl+Shift+L. Plain Cmd+L stays the browser's address bar. */
export function isFocusInputKey(event: ShortcutKeyEvent): boolean {
  return (
    event.key.toLowerCase() === 'l' &&
    Boolean(event.shiftKey) &&
    !event.altKey &&
    Boolean(event.metaKey) !== Boolean(event.ctrlKey)
  );
}

export type FindShortcut = 'open' | 'next' | 'previous';

/** Cmd+F, Cmd+G and Cmd+Shift+G on a Mac, Ctrl elsewhere: the keys browsers bind to find. */
export function findShortcutKey(event: ShortcutKeyEvent, mac: boolean): FindShortcut | null {
  const primary = mac ? event.metaKey : event.ctrlKey;
  const other = mac ? event.ctrlKey : event.metaKey;
  if (!primary || other || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === 'f') return event.shiftKey ? null : 'open';
  if (key === 'g') return event.shiftKey ? 'previous' : 'next';
  return null;
}

/** Apple keyboards find with Cmd, others with Ctrl. False where there is no browser. */
export const APPLE_PLATFORM = /Mac|iPhone|iPad/.test(globalThis.navigator?.userAgent ?? '');

/**
 * The find key a terminal gives up: all three on a Mac, where Cmd is no shell key, and only
 * Ctrl+F elsewhere, so Ctrl+G stays the shell's.
 */
function isTerminalFindKey(event: ShortcutKeyEvent, mac: boolean): boolean {
  const find = findShortcutKey(event, mac);
  return find === 'open' || (find !== null && mac);
}

/** Keys a focused terminal gives up, so the keyboard can leave it. It keeps all others. */
export function isTerminalReleaseKey(event: ShortcutKeyEvent, mac = APPLE_PLATFORM): boolean {
  return isInputToggleKey(event) || isFocusInputKey(event) || isTerminalFindKey(event, mac);
}

/**
 * The find key a press means, from anywhere: a text field, a composer, or a terminal, which gives
 * up the keys `isTerminalFindKey` names. A key an editor already took, such as Monaco's, stays its.
 */
export function stepFindShortcut(
  event: ShortcutKeyEvent,
  focus: ShortcutFocus,
  mac: boolean,
): FindShortcut | null {
  if (event.defaultPrevented || event.isComposing) return null;
  const find = findShortcutKey(event, mac);
  if (!find || (focus.terminal && !isTerminalFindKey(event, mac))) return null;
  return find === 'open' && event.repeat ? null : find;
}

function chordRoute(key: string): ChordRoute | undefined {
  return Object.entries(CHORD_ROUTES).find(([chordKey]) => chordKey === key)?.[1];
}

/** One key press on any page, given the `g` still waiting for its second key. */
export function stepGlobalShortcut(
  chordStartedAt: number | null,
  event: ShortcutKeyEvent,
  focus: ShortcutFocus,
  now: number,
): GlobalShortcutStep {
  const done = (action: GlobalShortcutAction): GlobalShortcutStep => ({
    action,
    chordStartedAt: null,
  });
  if (event.isComposing) return done(NONE);
  if (MODIFIER_KEYS.has(event.key)) return { action: NONE, chordStartedAt };

  if (isInputToggleKey(event) || isFocusInputKey(event)) {
    if (event.repeat) return done(NONE);
    const leaves = focus.terminal || (isInputToggleKey(event) && focus.editable);
    return done({ kind: leaves ? 'leave-input' : 'focus-input' });
  }
  if (
    focus.editable ||
    focus.terminal ||
    event.defaultPrevented ||
    event.repeat ||
    hasCommandModifier(event)
  ) {
    return done(NONE);
  }

  if (chordStartedAt !== null && now - chordStartedAt <= CHORD_TIMEOUT_MS) {
    const route = chordRoute(event.key);
    if (route) return done({ kind: 'navigate', route });
  }
  switch (event.key) {
    case 'g':
      return { action: { kind: 'start-chord' }, chordStartedAt: now };
    case 'i':
    case '/':
      return done({ kind: 'focus-input' });
    case '?':
      return done({ kind: 'show-shortcuts' });
    default:
      return done(NONE);
  }
}

export type WorkbenchShortcutAction =
  | { kind: 'none' }
  | { kind: 'step-row'; direction: -1 | 1 }
  | { kind: 'open-row' }
  | { kind: 'focus-search' }
  | { kind: 'select-pane'; index: number };

export interface WorkbenchShortcutFocus extends ShortcutFocus {
  /** Focus is on a link, button or other control that does its own thing with Enter and arrows. */
  control: boolean;
}

/** One key press in the `#sessions` workbench that no page-wide shortcut took. */
export function workbenchShortcut(
  event: ShortcutKeyEvent,
  focus: WorkbenchShortcutFocus,
): WorkbenchShortcutAction {
  if (event.defaultPrevented || event.isComposing || focus.editable || focus.terminal) return NONE;
  if (event.metaKey || event.ctrlKey || event.shiftKey) return NONE;
  if (event.altKey) {
    if (event.code === 'BracketLeft') return { kind: 'step-row', direction: -1 };
    if (event.code === 'BracketRight') return { kind: 'step-row', direction: 1 };
    return NONE;
  }
  if (event.key === 'j' || (event.key === 'ArrowDown' && !focus.control))
    return { kind: 'step-row', direction: 1 };
  if (event.key === 'k' || (event.key === 'ArrowUp' && !focus.control))
    return { kind: 'step-row', direction: -1 };
  if (event.repeat) return NONE;
  if (event.key === 'Enter' && !focus.control) return { kind: 'open-row' };
  if (event.key === 'f') return { kind: 'focus-search' };
  if (/^[1-5]$/.test(event.key)) return { kind: 'select-pane', index: Number(event.key) - 1 };
  return NONE;
}
