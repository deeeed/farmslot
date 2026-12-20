// Moves keyboard focus between the active message composer or terminal and the page around it.
// Every move here follows a key press or a Command Palette choice, never a render or a read.
import { isEditableHistoryTarget, isXtermNode } from './history-shortcuts.js';
import type { ShortcutFocus } from './keyboard-shortcuts-model.js';

/** Elements matching `selector` under `root`, in document order, through open shadow roots. */
export function deepQueryAll<K extends keyof HTMLElementTagNameMap>(
  selector: K,
  root?: ParentNode,
): HTMLElementTagNameMap[K][];
export function deepQueryAll(selector: string, root?: ParentNode): HTMLElement[];
export function deepQueryAll(selector: string, root: ParentNode = document): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    if (element.matches(selector)) found.push(element);
    if (element.shadowRoot) found.push(...deepQueryAll(selector, element.shadowRoot));
  }
  return found;
}

export function isShown(element: Element): boolean {
  return element.isConnected && element.checkVisibility({ visibilityProperty: true });
}

export function shortcutFocus(event: KeyboardEvent): ShortcutFocus {
  return {
    editable: isEditableHistoryTarget(event),
    terminal: event.composedPath().some(isXtermNode),
  };
}

/** Whether a dialog covers the page. Walks the page, so ask only once a shortcut has matched. */
export function isModalShown(): boolean {
  return deepQueryAll('[aria-modal="true"], dialog[open]').some(isShown);
}

export function deepActiveElement(): HTMLElement | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active instanceof HTMLElement ? active : null;
}

/** Whether the keyboard is in some text input, so something that finished loading must not take it. */
export function isTyping(): boolean {
  const active = deepActiveElement();
  return Boolean(active?.isContentEditable || active?.matches('input, textarea, select'));
}

type InputView = HTMLElementTagNameMap['native-session-view' | 'terminal-view'];

/** The view whose input the keyboard left last, so Shift+Escape returns to that split pane. */
let lastLeft: WeakRef<EventTarget> | undefined;

function focusView(view: InputView): boolean {
  return 'focusComposer' in view ? view.focusComposer() : view.focusTerminal();
}

/** Composers before terminals: a worker's chat hides the terminal it is shown in. */
function inputViews(root?: ParentNode): InputView[] {
  return [...deepQueryAll('native-session-view', root), ...deepQueryAll('terminal-view', root)];
}

/**
 * Focuses the visible composer or terminal: an open Co-Pilot drawer's first, then the view the key
 * press came from, the one left last, and the first on the page.
 */
export function focusVisibleInput(from: readonly EventTarget[] = []): boolean {
  const drawer = document.querySelector('.fa-copilot-overlay-drawer');
  if (drawer && inputViews(drawer).some(focusView)) return true;
  const views = inputViews();
  const last = lastLeft?.deref();
  const preferred = views.filter((view) => from.includes(view));
  return [...preferred, ...views.filter((view) => view === last), ...views].some(focusView);
}

/** `focusVisibleInput`, where the workbench also opens its selected session's input. */
export function focusPrimaryInput(from: readonly EventTarget[] = []): boolean {
  const [workbench] = deepQueryAll('sessions-workbench');
  return workbench ? workbench.focusPrimaryInput() : focusVisibleInput(from);
}

/** Gives the keyboard back to the page: the workbench's selected row, or nothing in particular. */
export function leaveInput(from: readonly EventTarget[]): void {
  const left = inputViews().find((view) => from.includes(view));
  if (left) lastLeft = new WeakRef(left);
  deepActiveElement()?.blur();
  deepQueryAll('sessions-workbench')[0]?.focusRail();
}

/** Focuses the Sessions search box in whichever Sessions view is open. */
export function focusSessionSearch(): boolean {
  const [workbench] = deepQueryAll('sessions-workbench');
  if (workbench) return workbench.focusSearch();
  const search = deepQueryAll('[data-testid="sessions-search"]').find(isShown);
  search?.focus();
  return Boolean(search);
}

const RETRY_MS = 60;
const GIVE_UP_MS = 5_000;
let stopWaiting: (() => void) | undefined;

/**
 * Finishes a focus the operator asked for once the view it opened has loaded. Their next key press
 * or click, or a newer request, ends the wait, so it can never take focus they have since moved.
 */
export function focusWhenReady(focus: () => boolean): void {
  stopWaiting?.();
  const giveUpAt = Date.now() + GIVE_UP_MS;
  const timer = setInterval(() => {
    if (focus() || Date.now() > giveUpAt) stop();
  }, RETRY_MS);
  const stop = () => {
    clearInterval(timer);
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('pointerdown', stop, true);
    if (stopWaiting === stop) stopWaiting = undefined;
  };
  stopWaiting = stop;
  window.addEventListener('keydown', stop, true);
  window.addEventListener('pointerdown', stop, true);
}
