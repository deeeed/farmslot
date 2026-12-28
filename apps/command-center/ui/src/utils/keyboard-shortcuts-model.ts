// Which shortcut a key press means. Pure: callers say where focus is, and act on the answer.
import type { ShellRoute } from '../components/app-shell-nav-model.js';

import { APPLE_PLATFORM } from './keyboard-chord.js';
import {
  CHORD_ROUTES,
  type ChordRoute,
  DEFAULT_SHORTCUT_BINDINGS,
  FRONT_DOOR_ACTIONS,
  type FrontDoorSurface,
  isTerminalShortcut,
  matchesShortcut,
  matchShortcut,
  NUMBERED_ROUTES,
  numberedRouteActionId,
  type ShortcutBindings,
  type ShortcutFocus,
} from './keyboard-shortcuts-registry.js';

/** How long after `g` its second key still counts. */
export const CHORD_TIMEOUT_MS = 800;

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

export type GlobalShortcutAction =
  | { kind: 'none' }
  | { kind: 'focus-input' }
  | { kind: 'leave-input' }
  | { kind: 'start-chord' }
  | { kind: 'navigate'; route: ShellRoute | ChordRoute }
  | { kind: 'toggle-sidebar' }
  | { kind: 'new-session' }
  | { kind: 'toggle-subscriptions' }
  | { kind: 'front-door'; surface: FrontDoorSurface }
  | { kind: 'show-shortcuts' };

export interface GlobalShortcutStep {
  action: GlobalShortcutAction;
  /** When the pending `g` was pressed, or null when none is pending. */
  chordStartedAt: number | null;
}

const NONE = { kind: 'none' } as const;
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
const ANYWHERE: ShortcutFocus = { editable: false, terminal: false };

function hasCommandModifier(event: ShortcutKeyEvent): boolean {
  return Boolean(event.metaKey || event.ctrlKey || event.altKey);
}

/** Shift+Escape moves between the active input and the page around it, from anywhere. */
export function isInputToggleKey(event: ShortcutKeyEvent): boolean {
  return event.key === 'Escape' && Boolean(event.shiftKey) && !hasCommandModifier(event);
}

/** Cmd+Shift+L on a Mac, Ctrl+Shift+L elsewhere. Plain Cmd+L stays the browser's address bar. */
export function isFocusInputKey(
  event: ShortcutKeyEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
  focus: ShortcutFocus = ANYWHERE,
): boolean {
  return matchesShortcut(event, 'input.focusAnywhere', bindings, focus, mac);
}

export type FindShortcut = 'open' | 'next' | 'previous';

const FIND_ACTIONS = {
  'find.open': 'open',
  'find.next': 'next',
  'find.previous': 'previous',
} as const satisfies Record<string, FindShortcut>;
const FIND_IDS = Object.keys(FIND_ACTIONS) as (keyof typeof FIND_ACTIONS)[];

/** Cmd+F, Cmd+G and Cmd+Shift+G on a Mac, Ctrl elsewhere, unless the operator rebound them. */
export function findShortcutKey(
  event: ShortcutKeyEvent,
  mac: boolean,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
  focus: ShortcutFocus = ANYWHERE,
): FindShortcut | null {
  const id = matchShortcut(event, FIND_IDS, bindings, focus, mac);
  return id ? FIND_ACTIONS[id] : null;
}

/**
 * Keys a focused terminal gives up, so the keyboard can leave it: Shift+Escape, the focus key,
 * find, and on a Mac the Cmd shortcuts of the shell. It keeps all others, Ctrl+B included.
 */
export function isTerminalReleaseKey(
  event: ShortcutKeyEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): boolean {
  return isInputToggleKey(event) || isTerminalShortcut(event, bindings, mac);
}

/**
 * The find key a press means, from anywhere: a text field, a composer, or a terminal, which gives
 * up the keys the registry lets it. A key an editor already took, such as Monaco's, stays its.
 */
export function stepFindShortcut(
  event: ShortcutKeyEvent,
  focus: ShortcutFocus,
  mac: boolean,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): FindShortcut | null {
  if (event.defaultPrevented || event.isComposing) return null;
  const find = findShortcutKey(event, mac, bindings, focus);
  return find === 'open' && event.repeat ? null : find;
}

/**
 * Whether a press asks to close the top layer. Option+W is text in a field, so it closes only from
 * the page or from `overlayField`, the one-line box of a dialog, which goes with it as on Escape.
 * A terminal gives up Cmd+W on a Mac and nothing else.
 */
export function isCloseLayerKey(
  event: ShortcutKeyEvent,
  focus: ShortcutFocus & { overlayField: boolean },
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  const editable = focus.editable && !focus.overlayField;
  const where = { editable, terminal: focus.terminal };
  return matchesShortcut(event, 'global.closeTopmost', bindings, where, mac);
}

function chordRoute(key: string): ChordRoute | undefined {
  return Object.entries(CHORD_ROUTES).find(([chordKey]) => chordKey === key)?.[1];
}

const FRONT_DOOR_IDS = Object.keys(FRONT_DOOR_ACTIONS) as (keyof typeof FRONT_DOOR_ACTIONS)[];

const SHELL_ACTION_IDS = [
  'global.toggleSidebar',
  'global.newSession',
  'global.subscriptions',
  ...NUMBERED_ROUTES.map((_, index) => numberedRouteActionId(index)),
];

/** Cmd shortcuts of the shell, which run from text fields too. */
function shellCommand(
  event: ShortcutKeyEvent,
  focus: ShortcutFocus,
  mac: boolean,
  bindings: ShortcutBindings,
): GlobalShortcutAction {
  if (event.defaultPrevented || event.repeat) return NONE;
  const surface = matchShortcut(event, FRONT_DOOR_IDS, bindings, focus, mac);
  if (surface) return { kind: 'front-door', surface: FRONT_DOOR_ACTIONS[surface] };
  const id = matchShortcut(event, SHELL_ACTION_IDS, bindings, focus, mac);
  if (id === 'global.toggleSidebar') return { kind: 'toggle-sidebar' };
  if (id === 'global.newSession') return { kind: 'new-session' };
  if (id === 'global.subscriptions') return { kind: 'toggle-subscriptions' };
  const route = NUMBERED_ROUTES.find((_, index) => numberedRouteActionId(index) === id)?.route;
  return route ? { kind: 'navigate', route } : NONE;
}

/** One key press on any page, given the `g` still waiting for its second key. */
export function stepGlobalShortcut(
  chordStartedAt: number | null,
  event: ShortcutKeyEvent,
  focus: ShortcutFocus,
  now: number,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): GlobalShortcutStep {
  const done = (action: GlobalShortcutAction): GlobalShortcutStep => ({
    action,
    chordStartedAt: null,
  });
  if (event.isComposing) return done(NONE);
  if (MODIFIER_KEYS.has(event.key)) return { action: NONE, chordStartedAt };

  const toggle = isInputToggleKey(event);
  if (toggle || isFocusInputKey(event, mac, bindings, focus)) {
    if (event.repeat) return done(NONE);
    const leaves = focus.terminal || (toggle && focus.editable);
    return done({ kind: leaves ? 'leave-input' : 'focus-input' });
  }
  const command = shellCommand(event, focus, mac, bindings);
  if (command.kind !== 'none') return done(command);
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
