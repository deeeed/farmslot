import { isDesktopClient } from '../desktop-connection.js';

export type HistoryShortcutDirection = 'back' | 'forward';

export interface HistoryShortcutEventLike {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  repeat?: boolean;
  target?: unknown;
  composedPath?: () => readonly unknown[];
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
  target?: KeydownEventSourceLike;
  history?: HistoryControllerLike;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .xterm';

function isEditableNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if ('tagName' in node && typeof node.tagName === 'string') {
    if (EDITABLE_TAGS.has(node.tagName.toUpperCase())) return true;
  }
  if ('isContentEditable' in node && node.isContentEditable === true) return true;
  if ('getAttribute' in node && typeof node.getAttribute === 'function') {
    const contentEditable: unknown = node.getAttribute('contenteditable');
    if (
      contentEditable === '' ||
      contentEditable === 'true' ||
      contentEditable === 'plaintext-only'
    ) {
      return true;
    }
  }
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
  if ('closest' in node && typeof node.closest === 'function') {
    return Boolean(node.closest(EDITABLE_SELECTOR));
  }
  return false;
}

export function isEditableHistoryTarget(
  event: Pick<HistoryShortcutEventLike, 'target' | 'composedPath'>,
): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const candidates: readonly unknown[] =
    path.length > 0 ? path : event.target ? [event.target] : [];
  return candidates.some((candidate) => isEditableNode(candidate));
}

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
): HistoryShortcutDirection | null {
  if (event.defaultPrevented || event.repeat) return null;

  if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    if (event.key === '[' || event.code === 'BracketLeft') return 'back';
    if (event.key === ']' || event.code === 'BracketRight') return 'forward';
    return null;
  }

  if (!event.metaKey && !event.ctrlKey && event.altKey && !event.shiftKey) {
    const direction =
      event.key === 'ArrowLeft' || event.code === 'ArrowLeft'
        ? 'back'
        : event.key === 'ArrowRight' || event.code === 'ArrowRight'
          ? 'forward'
          : null;
    if (!direction || isEditableHistoryTarget(event)) return null;
    return direction;
  }

  return null;
}

export function createHistoryShortcutHandler(
  history: HistoryControllerLike,
): (event: HistoryShortcutEventLike) => boolean {
  return (event) => {
    const direction = resolveHistoryShortcutDirection(event);
    if (!direction) return false;
    event.preventDefault();
    if (direction === 'back') history.back();
    else history.forward();
    return true;
  };
}

/**
 * Installs browser-only Back/Forward keyboard shortcuts (`Cmd+[` / `Cmd+]` and
 * non-editable `Alt+ArrowLeft` / `Alt+ArrowRight`). Skipped in the Electron
 * desktop client, where native `History` menu accelerators own navigation.
 */
export function installHistoryShortcuts(options: InstallHistoryShortcutsOptions = {}): () => void {
  const isDesktop = options.isDesktop ?? isDesktopClient;
  if (isDesktop()) return () => {};
  const target = options.target ?? (typeof window !== 'undefined' ? window : undefined);
  const history = options.history ?? (typeof window !== 'undefined' ? window.history : undefined);
  if (!target || !history) return () => {};
  const handleKeydown = createHistoryShortcutHandler(history);
  const listener = (event: HistoryShortcutEventLike) => {
    handleKeydown(event);
  };
  target.addEventListener('keydown', listener);
  return () => {
    target.removeEventListener('keydown', listener);
  };
}
