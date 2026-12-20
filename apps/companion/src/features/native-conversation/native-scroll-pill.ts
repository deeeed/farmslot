import { NATIVE_DRAG_HOLD_MS, NATIVE_FLING_HOLD_MS } from '../../lib/native-conversation';

/** How long the pill stays after the reader's last scroll movement. */
export const SCROLL_PILL_IDLE_MS = 1_300;

/**
 * What happened to the transcript: the reader's finger took it (`drag`), it coasts (`fling`), it
 * was let go (`release`), it moved (`scroll`), it has been still long enough (`idle`), or a
 * control takes the reader somewhere else (`leave`).
 */
export type ScrollPillEvent = 'drag' | 'fling' | 'release' | 'scroll' | 'idle' | 'leave';

export interface ScrollPillState {
  visible: boolean;
  /** Until when a scroll event counts as the reader's. */
  readerUntil: number;
  holdMs: number;
}

export const SCROLL_PILL_HIDDEN: ScrollPillState = { visible: false, readerUntil: 0, holdMs: 0 };

/**
 * Only a movement the reader makes shows the pill: a streamed answer scrolls the list to its end
 * many times a second, and must not keep the pill on screen. The holds are the transcript
 * follow's own, so both agree on whose scroll it is.
 */
export function nextScrollPill(
  state: ScrollPillState,
  event: ScrollPillEvent,
  now: number,
): ScrollPillState {
  switch (event) {
    case 'drag':
      return { ...state, holdMs: NATIVE_DRAG_HOLD_MS, readerUntil: now + NATIVE_DRAG_HOLD_MS };
    case 'fling':
      return { ...state, holdMs: NATIVE_FLING_HOLD_MS, readerUntil: now + NATIVE_FLING_HOLD_MS };
    case 'release':
      return { ...state, readerUntil: 0 };
    case 'scroll':
      if (now >= state.readerUntil) return state;
      return { ...state, visible: true, readerUntil: now + state.holdMs };
    case 'idle':
      return { ...state, visible: false };
    case 'leave':
      // Also ends a fling still coasting: the jump's own scroll is not the reader's.
      return SCROLL_PILL_HIDDEN;
  }
}

/** The pill's visibility, outside React state: the transcript does not render when it changes. */
export interface ScrollPill {
  read: () => boolean;
  subscribe: (listener: () => void) => () => void;
  send: (event: ScrollPillEvent) => void;
  dispose: () => void;
}

export function createScrollPill(): ScrollPill {
  let state = SCROLL_PILL_HIDDEN;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const send = (event: ScrollPillEvent) => {
    const before = state;
    state = nextScrollPill(before, event, Date.now());
    if (event === 'leave') clearTimeout(idle);
    if (event === 'scroll' && state !== before) {
      clearTimeout(idle);
      idle = setTimeout(() => send('idle'), SCROLL_PILL_IDLE_MS);
    }
    if (state.visible !== before.visible) for (const listener of listeners) listener();
  };
  return {
    read: () => state.visible,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send,
    dispose: () => clearTimeout(idle),
  };
}
