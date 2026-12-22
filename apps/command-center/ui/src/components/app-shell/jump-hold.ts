// Holding the route-jump modifier over the collapsed sidebar shows each route's digit.
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import { isModalShown, shortcutFocus } from '../../utils/keyboard-focus.js';
import type { ShortcutKeyEvent } from '../../utils/keyboard-shortcuts-model.js';

import type { AppShellHost } from './types.js';

const HOLD_MS = 150;
const HELD_ATTRIBUTE = 'data-jump-held';
const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift']);

export type JumpModifier = 'Mod' | 'Alt';

/** The route-jump modifier this key press starts to hold, when no other modifier is down. */
export function heldJumpModifier(
  event: ShortcutKeyEvent,
  mac = APPLE_PLATFORM,
): JumpModifier | null {
  const down = [event.metaKey, event.ctrlKey, event.altKey, event.shiftKey].filter(Boolean).length;
  if (down !== 1) return null;
  if (event.key === 'Alt') return 'Alt';
  return event.key === (mac ? 'Meta' : 'Control') ? 'Mod' : null;
}

/**
 * Marks the shell with the modifier held for `HOLD_MS`; the stylesheet shows the digits, so holding
 * a key renders nothing. Another key pressed sooner is a shortcut of its own and shows none.
 */
export function connectJumpHold(host: AppShellHost & Element): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const clear = () => {
    cancel();
    host.removeAttribute(HELD_ATTRIBUTE);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const held = heldJumpModifier(event);
    if (!held) {
      // A second modifier makes another chord; a digit pressed while the digits show keeps them.
      if (MODIFIER_KEYS.has(event.key)) clear();
      else cancel();
      return;
    }
    if (event.repeat || host._sidebarExpanded) return;
    // Show digits only where pressing one would jump: Option types text in a field or a terminal.
    const focus = shortcutFocus(event);
    if (held === 'Alt' ? focus.editable || focus.terminal : focus.terminal && !APPLE_PLATFORM)
      return;
    cancel();
    timer = setTimeout(() => {
      if (!isModalShown()) host.setAttribute(HELD_ATTRIBUTE, held);
    }, HOLD_MS);
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (MODIFIER_KEYS.has(event.key)) clear();
  };
  // Capture: a terminal or an editor may stop the press, and the hold is not theirs.
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', clear);
  return () => {
    clear();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', clear);
    document.removeEventListener('visibilitychange', clear);
  };
}
