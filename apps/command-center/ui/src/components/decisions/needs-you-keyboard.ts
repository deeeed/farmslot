// Keyboard triage of the Needs You page: `j`/`k` move the active row, Enter opens it, Escape lets go.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  deepActiveElement,
  deepQueryAll,
  isModalShown,
  isShown,
  shortcutFocus,
} from '../../utils/keyboard-focus.js';

import { needsYouKeyAction, stepNeedsYouKey } from './needs-you-model.js';

export interface NeedsYouKeyboardHost extends ReactiveControllerHost {
  readonly renderRoot: HTMLElement | DocumentFragment;
  activeKey: string;
  /** Row keys in the order they are shown. */
  shownKeys(): readonly string[];
  openRow(key: string): void;
}

/** Controls that act on Enter themselves. */
const CONTROL_SELECTOR = 'a[href], button, summary, audio, video, [role="menuitem"]';

function fromControl(event: KeyboardEvent): boolean {
  const [target] = event.composedPath();
  return target instanceof Element && target.closest(CONTROL_SELECTOR) !== null;
}

/** A dialog or an open menu, such as Quick Actions, owns the keys while it covers the page. */
function isPageCovered(): boolean {
  return isModalShown() || deepQueryAll('[role="menu"]').some(isShown);
}

/** Pressed inside an overlay that leaves the page visible, such as the Co-Pilot drawer. */
function fromOverlay(event: KeyboardEvent): boolean {
  return event
    .composedPath()
    .some((node) => node instanceof Element && node.matches('[role="dialog"], [role="menu"]'));
}

export class NeedsYouKeyboard implements ReactiveController {
  constructor(private readonly host: NeedsYouKeyboardHost) {
    host.addController(this);
  }

  hostConnected(): void {
    window.addEventListener('keydown', this.onKeyDown);
  }

  hostDisconnected(): void {
    window.removeEventListener('keydown', this.onKeyDown);
  }

  // The shell's own listener runs first and prevents what it takes.
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const action = needsYouKeyAction(event, {
      ...shortcutFocus(event),
      control: fromControl(event),
    });
    if (!action || fromOverlay(event) || isPageCovered()) return;
    if ((action === 'next' || action === 'previous') && this.diffHasKeys()) return;
    const { activeKey } = this.host;
    if (action === 'open') {
      if (!activeKey) return;
      this.host.openRow(activeKey);
    } else if (action === 'clear') {
      if (!activeKey) return;
      this.host.activeKey = '';
      const focused = deepActiveElement();
      if (focused && this.host.renderRoot.contains(focused)) focused.blur();
    } else {
      const next = stepNeedsYouKey(this.host.shownKeys(), activeKey, action === 'next' ? 1 : -1);
      if (!next) return;
      this.host.activeKey = next;
      void this.host.updateComplete.then(() => this.focusRow(next));
    }
    event.preventDefault();
  };

  /** A proposal's diff under the pointer or in focus steps its own hunks with `j` and `k`. */
  private diffHasKeys(): boolean {
    return Boolean(
      this.host.renderRoot.querySelector('diff-review:hover, diff-review:focus-within'),
    );
  }

  private focusRow(key: string): void {
    const row = this.host.renderRoot.querySelector<HTMLElement>(
      `[data-needs-you-key="${CSS.escape(key)}"]`,
    );
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }
}
