import {
  isEditableShortcutTarget,
  type SplitDrawerShortcutTargetLike,
} from '../components/chat/native-session-steer-model.js';
import { isDesktopClient } from '../desktop-connection.js';

import { APPLE_PLATFORM } from './keyboard-chord.js';
import {
  DEFAULT_SHORTCUT_BINDINGS,
  matchShortcut,
  type ShortcutBindings,
  type ShortcutFocus,
} from './keyboard-shortcuts-registry.js';

const HISTORY_IDS = ['nav.back', 'nav.forward'] as const;

export type HistoryShortcutDirection = 'back' | 'forward';

export type HistoryShortcutTargetLike =
  | (SplitDrawerShortcutTargetLike & {
      classList?: { contains?: (token: string) => boolean };
    })
  | EventTarget;

export interface HistoryShortcutEventLike {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  repeat?: boolean;
  target?: HistoryShortcutTargetLike | null;
  composedPath?: () => readonly HistoryShortcutTargetLike[];
  preventDefault: () => void;
}

export interface HistoryControllerLike {
  back: () => void;
  forward: () => void;
}

export interface KeydownEventSourceLike {
  addEventListener: (type: 'keydown', listener: (event: HistoryShortcutEventLike) => void) => void;
  removeEventListener: (
    type: 'keydown',
    listener: (event: HistoryShortcutEventLike) => void,
  ) => void;
}

export interface InstallHistoryShortcutsOptions {
  isDesktop?: () => boolean;
  /** The bindings in force at each key press; the defaults when omitted. */
  bindings?: () => ShortcutBindings;
  mac?: boolean;
  target?: KeydownEventSourceLike;
  history?: HistoryControllerLike;
}

export function isXtermNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (
    'classList' in node &&
    node.classList &&
    typeof node.classList === 'object' &&
    'contains' in node.classList &&
    typeof node.classList.contains === 'function' &&
    Boolean(node.classList.contains('xterm'))
  ) {
    return true;
  }
  return 'closest' in node && typeof node.closest === 'function' && Boolean(node.closest('.xterm'));
}

export function isEditableHistoryTarget(
  event: Pick<HistoryShortcutEventLike, 'target' | 'composedPath'>,
): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const candidates: readonly HistoryShortcutTargetLike[] =
    path.length > 0 ? path : event.target ? [event.target] : [];
  return candidates.some(
    (candidate) => isXtermNode(candidate) || isEditableShortcutTarget({ target: candidate }),
  );
}

function historyFocus(
  event: Pick<HistoryShortcutEventLike, 'target' | 'composedPath'>,
): ShortcutFocus {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const candidates: readonly HistoryShortcutTargetLike[] =
    path.length > 0 ? path : event.target ? [event.target] : [];
  return {
    terminal: candidates.some(isXtermNode),
    editable: candidates.some((candidate) => isEditableShortcutTarget({ target: candidate })),
  };
}

/**
 * Back and Forward: Cmd+[ and Cmd+] (Ctrl off a Mac) from anywhere but a shell, and Alt+Left and
 * Alt+Right outside text fields and terminals, unless the operator rebound them.
 */
export function resolveHistoryShortcutDirection(
  event: Pick<
    HistoryShortcutEventLike,
    | 'key'
    | 'code'
    | 'metaKey'
    | 'ctrlKey'
    | 'altKey'
    | 'shiftKey'
    | 'defaultPrevented'
    | 'repeat'
    | 'target'
    | 'composedPath'
  >,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): HistoryShortcutDirection | null {
  if (event.defaultPrevented || event.repeat || event.key === undefined) return null;
  // A native KeyboardEvent keeps its fields on the prototype, so spreading it would drop them.
  const keyEvent = {
    key: event.key,
    code: event.code,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
  };
  const id = matchShortcut(keyEvent, HISTORY_IDS, bindings, historyFocus(event), mac);
  return id === 'nav.back' ? 'back' : id === 'nav.forward' ? 'forward' : null;
}

export function createHistoryShortcutHandler(
  history: HistoryControllerLike,
  bindings: () => ShortcutBindings = () => DEFAULT_SHORTCUT_BINDINGS,
  mac = APPLE_PLATFORM,
): (event: HistoryShortcutEventLike) => boolean {
  return (event) => {
    const direction = resolveHistoryShortcutDirection(event, mac, bindings());
    if (!direction) return false;
    event.preventDefault();
    if (direction === 'back') history.back();
    else history.forward();
    return true;
  };
}

/** In the desktop app the History menu owns each action's first chord; the page runs the others. */
function withoutMenuChords(read: () => ShortcutBindings): () => ShortcutBindings {
  let source: ShortcutBindings | null = null;
  let result: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS;
  return () => {
    const bindings = read();
    if (bindings !== source) {
      source = bindings;
      const next = new Map(bindings);
      for (const id of HISTORY_IDS) next.set(id, (bindings.get(id) ?? []).slice(1));
      result = next;
    }
    return result;
  };
}

/**
 * Installs Back/Forward keyboard shortcuts (`Cmd+[` / `Cmd+]`, and `Alt+ArrowLeft` /
 * `Alt+ArrowRight` outside text fields, unless rebound). In the Electron desktop client the
 * History menu's accelerators own the first chord of each, so the page handles only the rest.
 */
export function installHistoryShortcuts(options: InstallHistoryShortcutsOptions = {}): () => void {
  const isDesktop = options.isDesktop ?? isDesktopClient;
  const target = options.target ?? (typeof window !== 'undefined' ? window : undefined);
  const history = options.history ?? (typeof window !== 'undefined' ? window.history : undefined);
  if (!target || !history) return () => {};
  const bindings = options.bindings ?? (() => DEFAULT_SHORTCUT_BINDINGS);
  const handleKeydown = createHistoryShortcutHandler(
    history,
    isDesktop() ? withoutMenuChords(bindings) : bindings,
    options.mac,
  );
  const listener = (event: HistoryShortcutEventLike) => {
    handleKeydown(event);
  };
  target.addEventListener('keydown', listener);
  return () => {
    target.removeEventListener('keydown', listener);
  };
}
