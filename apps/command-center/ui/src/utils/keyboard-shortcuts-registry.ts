// Every Command Center keyboard shortcut: what it does, its default keys, and where it may run.
// The shell, Slot View, the desktop menu, the `?` reference and Settings all read this one list.
import { SHELL_NAV_ITEMS, type ShellRoute } from '../components/app-shell-nav-model.js';

import {
  type Chord,
  type ChordKeyEvent,
  isBrowserTabChord,
  isCommandChord,
  matchesChord,
  normalizeChord,
  parseChord,
} from './keyboard-chord.js';

export const SHORTCUT_GROUP_IDS = [
  'global',
  'navigation',
  'find',
  'sessions',
  'terminal',
  'slot',
] as const;

export type ShortcutGroupId = (typeof SHORTCUT_GROUP_IDS)[number];

export const SHORTCUT_GROUP_TITLES: Readonly<Record<ShortcutGroupId, string>> = {
  global: 'Global',
  navigation: 'Navigation',
  find: 'Find',
  sessions: 'Sessions & Input',
  terminal: 'Terminal',
  slot: 'Slot View',
};

export interface ShortcutAction {
  id: string;
  group: ShortcutGroupId;
  label: string;
  /** Default chords, such as `Mod+B`. Empty for keys only `keys` can describe. */
  defaults: readonly string[];
  /** Keys shown instead of chords, such as `g s` or `1 – 5`. Such a shortcut cannot be rebound. */
  keys?: readonly string[];
  /** The operator may rebind it in Settings. */
  customizable: boolean;
  /** Runs while typing in a text field. Chords without Cmd or Ctrl never do. */
  editable?: boolean;
  /**
   * Runs from a focused terminal: `mac` only on a Mac with Cmd, which is no shell key; `all` also
   * with Ctrl elsewhere. A terminal keeps every other key.
   */
  terminal?: 'mac' | 'all';
  /** Exists only on this platform, such as a Cmd alias with no Ctrl twin. */
  platform?: 'mac';
}

/** Second key of a `g` chord, and the page it opens. */
export const CHORD_ROUTES = {
  h: 'home',
  s: 'sessions',
  f: 'fleet',
  d: 'decisions',
  p: 'prs',
  r: 'drops',
  c: 'copilot',
  ',': 'settings',
} as const;

export type ChordRoute = (typeof CHORD_ROUTES)[keyof typeof CHORD_ROUTES];

const CHORD_ROUTE_LABELS: Readonly<Record<ChordRoute, string>> = {
  home: 'Home',
  sessions: 'Sessions',
  fleet: 'Fleet',
  decisions: 'Needs You',
  prs: 'PRs',
  drops: 'Drops',
  copilot: 'Co-Pilot',
  settings: 'Settings',
};

/** Setup leaves the sidebar once connected, so it takes no digit. */
const UNNUMBERED_ROUTES: ReadonlySet<ShellRoute> = new Set<ShellRoute>(['onboarding']);

/** The top sidebar routes `Mod+1` … `Mod+9` and `Alt+1` … `Alt+9` open, in sidebar order. */
export const NUMBERED_ROUTES: readonly { route: ShellRoute; label: string }[] =
  SHELL_NAV_ITEMS.filter((item) => item.section === 'primary' && !UNNUMBERED_ROUTES.has(item.route))
    .slice(0, 9)
    .map(({ route, label }) => ({ route, label }));

export function numberedRouteActionId(index: number): string {
  return `nav.goto${index + 1}`;
}

const fixed = (
  id: string,
  group: ShortcutGroupId,
  label: string,
  keys: readonly string[],
  defaults: readonly string[] = [],
): ShortcutAction => ({ id, group, label, keys, defaults, customizable: false });

/** What each front-door shortcut opens: the Command Bar, or one of its modes and panels. */
export const FRONT_DOOR_ACTIONS = {
  'global.commandBar': 'bar',
  'global.captureIdea': 'idea',
  'global.quickShell': 'shell',
  'global.fleetHealth': 'fleet',
} as const;

export type FrontDoorSurface = (typeof FRONT_DOOR_ACTIONS)[keyof typeof FRONT_DOOR_ACTIONS];

const globalKey = (id: string, label: string, defaults: readonly string[]): ShortcutAction => ({
  id,
  group: 'global',
  label,
  defaults,
  customizable: true,
  editable: true,
  terminal: 'mac',
});

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  globalKey('global.commandBar', 'Command Bar', ['Mod+K', 'Mod+J']),
  globalKey('global.captureIdea', 'Capture an Idea', ['Mod+I']),
  globalKey('global.subscriptions', 'Subscriptions', ['Mod+U']),
  // A browser keeps Cmd+Shift+T to reopen a tab, and macOS may take Cmd+H to hide the app.
  globalKey('global.quickShell', 'Quick Shell', ['Mod+Shift+T', 'Alt+Shift+T']),
  globalKey('global.fleetHealth', 'Fleet Health', ['Mod+H', 'Alt+H']),
  {
    id: 'global.commandPalette',
    group: 'global',
    label: 'Command Palette',
    terminal: 'mac',
    defaults: ['Mod+Shift+K'],
    customizable: true,
    editable: true,
  },
  {
    id: 'global.copilot',
    group: 'global',
    label: 'Co-Pilot drawer',
    terminal: 'mac',
    defaults: ['Mod+Shift+J'],
    customizable: true,
    editable: true,
  },
  {
    id: 'global.toggleSidebar',
    group: 'global',
    label: 'Toggle App Sidebar',
    defaults: ['Mod+B'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  {
    id: 'global.newSession',
    group: 'global',
    label: 'New Session',
    defaults: ['Mod+Alt+N'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  {
    id: 'global.closeTopmost',
    group: 'global',
    label: 'Close the top dialog, drawer or Sessions pane',
    defaults: ['Mod+W', 'Alt+W'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  fixed('global.showShortcuts', 'global', 'This list', ['?']),
  ...NUMBERED_ROUTES.map(
    ({ label }, index): ShortcutAction => ({
      id: numberedRouteActionId(index),
      group: 'navigation',
      label: `Go to ${label}`,
      // A browser keeps Cmd+digit for its tabs, so a tab answers to Option+digit.
      defaults: [`Mod+${index + 1}`, `Alt+${index + 1}`],
      customizable: true,
      editable: true,
      terminal: 'mac',
    }),
  ),
  ...Object.entries(CHORD_ROUTES).map(([key, route]) =>
    fixed(`nav.chord.${route}`, 'navigation', `Go to ${CHORD_ROUTE_LABELS[route]}`, [`g ${key}`]),
  ),
  {
    id: 'nav.back',
    group: 'navigation',
    label: 'Back',
    defaults: ['Mod+[', 'Alt+Left'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  {
    id: 'nav.forward',
    group: 'navigation',
    label: 'Forward',
    defaults: ['Mod+]', 'Alt+Right'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  {
    id: 'find.open',
    group: 'find',
    label: 'Search box of the open dialog or page; again: find on page',
    defaults: ['Mod+F'],
    customizable: true,
    editable: true,
    terminal: 'all',
  },
  {
    id: 'find.next',
    group: 'find',
    label: 'Find: next match',
    defaults: ['Mod+G'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  {
    id: 'find.previous',
    group: 'find',
    label: 'Find: previous match',
    defaults: ['Mod+Shift+G'],
    customizable: true,
    editable: true,
    terminal: 'mac',
  },
  {
    id: 'find.file',
    group: 'find',
    label: 'Find a file of the open slot or session',
    defaults: ['Mod+P', 'Mod+O'],
    customizable: true,
    editable: true,
    // Ctrl+P and Ctrl+O belong to the shell.
    terminal: 'mac',
  },
  fixed('find.bar', 'find', 'Find bar: next, previous, close', ['Enter', 'Shift+Enter', 'Esc']),
  fixed('input.focus', 'sessions', 'Type in the open chat or terminal', ['i', '/']),
  fixed('input.toggle', 'sessions', 'Leave the input, or go back to it', ['Shift+Esc']),
  {
    id: 'input.focusAnywhere',
    group: 'sessions',
    label: 'Type in the open chat or terminal, from anywhere',
    defaults: ['Mod+Shift+L'],
    customizable: true,
    editable: true,
    terminal: 'all',
  },
  {
    id: 'chat.voiceRecord',
    group: 'sessions',
    label: 'Start or stop voice dictation in the open chat',
    defaults: ['Mod+Alt+V'],
    customizable: true,
    editable: true,
  },
  {
    id: 'sessions.workspaceBeside',
    group: 'sessions',
    label: 'Workspace beside the chat',
    defaults: ['Mod+Shift+D'],
    customizable: true,
    editable: true,
  },
  {
    ...fixed(
      'sessions.workspaceBesideAlias',
      'sessions',
      'Workspace beside the chat, outside text fields',
      [],
      ['Mod+D'],
    ),
    platform: 'mac',
  },
  fixed(
    'sessions.clearGrid',
    'sessions',
    'Sessions grid: close every displayed pane',
    [],
    ['Alt+Shift+W'],
  ),
  fixed('workbench.step', 'sessions', 'Workbench: next or previous session', [
    'j',
    'k',
    'Down',
    'Up',
    'Alt+]',
    'Alt+[',
  ]),
  fixed('workbench.open', 'sessions', 'Workbench: open the session and type in it', ['Enter']),
  fixed('workbench.search', 'sessions', 'Workbench: search. Enter opens the first match', ['f']),
  fixed('workbench.tabs', 'sessions', 'Workbench: inspector tab', ['1 – 5']),
  fixed('terminal.shell', 'terminal', 'Sent to the shell, like every other key', [
    'Esc',
    'Ctrl+C',
    'Ctrl+B',
  ]),
  fixed('slot.switch', 'slot', 'Previous or next slot', [], ['Alt+[', 'Alt+]']),
  {
    id: 'slot.fileSidebar',
    group: 'slot',
    label: 'Slot files',
    defaults: ['Mod+Shift+B'],
    customizable: true,
    editable: true,
  },
  {
    id: 'slot.resourcePanel',
    group: 'slot',
    label: 'Slot devices',
    defaults: ['Mod+Shift+S'],
    customizable: true,
  },
  {
    id: 'slot.newFile',
    group: 'slot',
    label: 'New file',
    defaults: ['Mod+N'],
    customizable: true,
    editable: true,
  },
  {
    id: 'slot.save',
    group: 'slot',
    label: 'Save the open file',
    defaults: ['Mod+S'],
    customizable: true,
    editable: true,
  },
];

const ACTIONS_BY_ID = new Map(SHORTCUT_ACTIONS.map((action) => [action.id, action]));

export function shortcutAction(id: string): ShortcutAction | undefined {
  return ACTIONS_BY_ID.get(id);
}

/** Action id → the chords it answers to now. */
export type ShortcutBindings = ReadonlyMap<string, readonly string[]>;

/**
 * Defaults with the operator's overrides on top. An override for an unknown or fixed action, or a
 * chord this client cannot read, is skipped so a newer client's choice never breaks this one.
 */
export function resolveShortcutBindings(
  overrides: Readonly<Record<string, string>>,
  mac: boolean,
): ShortcutBindings {
  const bindings = new Map<string, readonly string[]>();
  for (const action of SHORTCUT_ACTIONS) {
    const override = Object.hasOwn(overrides, action.id) ? overrides[action.id] : undefined;
    const chord = action.customizable && override ? normalizeChord(override, mac) : null;
    bindings.set(action.id, chord ? [chord] : action.defaults);
  }
  return bindings;
}

/**
 * The bindings to act on and to show. A default that came later than an operator's choice of the
 * same chord gives way to it; Settings still reports the two as a conflict.
 */
export function effectiveShortcutBindings(
  overrides: Readonly<Record<string, string>>,
  mac: boolean,
): ShortcutBindings {
  const bindings = new Map(resolveShortcutBindings(overrides, mac));
  const chosen = new Set(
    [...bindings].flatMap(([id, chords]) =>
      chords === ACTIONS_BY_ID.get(id)?.defaults ? [] : chords,
    ),
  );
  for (const [id, chords] of bindings) {
    if (chords === ACTIONS_BY_ID.get(id)?.defaults)
      bindings.set(
        id,
        chords.filter((chord) => !chosen.has(normalizeChord(chord, mac) ?? chord)),
      );
  }
  return bindings;
}

export const DEFAULT_SHORTCUT_BINDINGS: ShortcutBindings = resolveShortcutBindings({}, false);

export interface ShortcutFocus {
  /** Focus is in a text field or an editor. */
  editable: boolean;
  /** Focus is in an xterm, which owns every bare key. */
  terminal: boolean;
}

/**
 * The chord to show for an action: its first one, or in a browser tab the first the browser hands
 * over. An operator's own choice is the only chord, so it always shows.
 */
export function shownChord(chords: readonly string[], appWindow: boolean): string | undefined {
  if (appWindow) return chords[0];
  const reaches = (text: string) => {
    const chord = parseChord(text);
    return chord !== null && !isBrowserTabChord(chord);
  };
  return chords.find(reaches) ?? chords[0];
}

/** Whether an action exists on this platform. */
export function onPlatform(action: ShortcutAction, mac: boolean): boolean {
  return action.platform !== 'mac' || mac;
}

/**
 * Control+C interrupts, Control+W erases a word and Control+B is the tmux prefix: a terminal keeps
 * them whatever an operator binds to them. Off a Mac, Control is `Mod`.
 */
export function isTerminalReservedChord(chord: Chord, mac: boolean): boolean {
  const control = mac ? chord.ctrl && !chord.mod : chord.mod || chord.ctrl;
  return control && !chord.alt && !chord.shift && ['B', 'C', 'W'].includes(chord.key);
}

/** Whether `chord` may run `action` where focus is. */
function allowedHere(
  action: ShortcutAction,
  chord: Chord,
  focus: ShortcutFocus,
  mac: boolean,
): boolean {
  if (!onPlatform(action, mac)) return false;
  if (focus.terminal) {
    if (isTerminalReservedChord(chord, mac)) return false;
    if (!action.terminal || !chord.mod) return false;
    return action.terminal === 'all' || mac;
  }
  if (focus.editable) return Boolean(action.editable) && isCommandChord(chord);
  return true;
}

/** Whether a key press is one of `id`'s chords and may run where focus is. */
export function matchesShortcut(
  event: ChordKeyEvent,
  id: string,
  bindings: ShortcutBindings,
  focus: ShortcutFocus,
  mac: boolean,
): boolean {
  const action = ACTIONS_BY_ID.get(id);
  if (!action) return false;
  return (bindings.get(id) ?? []).some((text) => {
    const chord = parseChord(text);
    return Boolean(
      chord && matchesChord(event, chord, mac) && allowedHere(action, chord, focus, mac),
    );
  });
}

/** The first of `ids` a key press runs, given where focus is. */
export function matchShortcut<Id extends string>(
  event: ChordKeyEvent,
  ids: readonly Id[],
  bindings: ShortcutBindings,
  focus: ShortcutFocus,
  mac: boolean,
): Id | null {
  return ids.find((id) => matchesShortcut(event, id, bindings, focus, mac)) ?? null;
}

/** Shortcuts a focused terminal hands to the page rather than the shell. */
export function isTerminalShortcut(
  event: ChordKeyEvent,
  bindings: ShortcutBindings,
  mac: boolean,
): boolean {
  const focus = { editable: false, terminal: true };
  return SHORTCUT_ACTIONS.some(
    (action) => action.terminal && matchesShortcut(event, action.id, bindings, focus, mac),
  );
}
