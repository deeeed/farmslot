/**
 * Pure open/close lifecycle of one `<BottomSheet>`.
 *
 * `closing` keeps the sheet on screen while it slides out. `awaiting-dismiss` covers the gap between
 * hiding an iOS `<Modal>` and UIKit reporting it gone: presenting another modal earlier is refused.
 * `reopening` is a sheet opened again inside that gap. It waits for the report too, because React
 * Native applies a late one to the new presentation and then never reports the next close.
 * `reopen-ready` is that report arriving: `followOwner` resolves it in the same render, so it opens
 * only if the owner still wants it.
 */
export type SheetPhase =
  | 'closed'
  | 'open'
  | 'closing'
  | 'awaiting-dismiss'
  | 'reopening'
  | 'reopen-ready';

export interface SheetPresence {
  phase: SheetPhase;
  /** Bumped on every open, so a close that finishes late cannot hide a reopened sheet. */
  cycle: number;
  /** Completed dismissals; `onDismiss` fires once for each. */
  dismissals: number;
}

export type SheetPresenceEvent =
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'close-finished'; cycle: number; awaitsNativeDismiss: boolean }
  | { type: 'native-dismissed' };

export function initialSheetPresence(visible: boolean): SheetPresence {
  return { phase: visible ? 'open' : 'closed', cycle: 0, dismissals: 0 };
}

export function reduceSheetPresence(
  state: SheetPresence,
  event: SheetPresenceEvent,
): SheetPresence {
  switch (event.type) {
    case 'open':
      if (wantsSheetOpen(state.phase)) return state;
      return state.phase === 'awaiting-dismiss'
        ? { ...state, phase: 'reopening' }
        : { ...state, phase: 'open', cycle: state.cycle + 1 };
    case 'close':
      if (state.phase === 'reopening') return { ...state, phase: 'awaiting-dismiss' };
      if (state.phase === 'reopen-ready') {
        return { ...state, phase: 'closed', dismissals: state.dismissals + 1 };
      }
      return state.phase === 'open' ? { ...state, phase: 'closing' } : state;
    case 'close-finished':
      if (state.phase !== 'closing' || event.cycle !== state.cycle) return state;
      return event.awaitsNativeDismiss
        ? { ...state, phase: 'awaiting-dismiss' }
        : { ...state, phase: 'closed', dismissals: state.dismissals + 1 };
    case 'native-dismissed':
      // The reopened sheet keeps its owed `onDismiss` for the next close: a follow-up modal presented
      // now would collide with it.
      if (state.phase === 'reopening') return { ...state, phase: 'reopen-ready' };
      return state.phase === 'awaiting-dismiss'
        ? { ...state, phase: 'closed', dismissals: state.dismissals + 1 }
        : state;
  }
}

/** The owner asked for an open sheet, shown already or not. */
export function wantsSheetOpen(phase: SheetPhase): boolean {
  return phase === 'open' || phase === 'reopening';
}

/** What the sheet must do next to match its owner's `visible`; `null` once it does. */
export function followOwner(phase: SheetPhase, visible: boolean): SheetPresenceEvent | null {
  if (phase !== 'reopen-ready' && visible === wantsSheetOpen(phase)) return null;
  return { type: visible ? 'open' : 'close' };
}

/** Waits on UIKit, which reports nothing for a modal it never got to present. */
export function isAwaitingNativeDismiss(phase: SheetPhase): boolean {
  return phase === 'awaiting-dismiss' || phase === 'reopening';
}

/** The sheet subtree renders only while it can be seen. */
export function isSheetOnScreen(phase: SheetPhase): boolean {
  return phase === 'open' || phase === 'closing';
}

/** iOS reports a hidden `<Modal>` through its own `onDismiss`; everything else is done at close end. */
export function awaitsNativeDismiss(params: {
  platform: string;
  presentation: 'overlay' | 'modal';
  hasOnDismiss: boolean;
}): boolean {
  return params.platform === 'ios' && params.presentation === 'modal' && params.hasOnDismiss;
}

/** Instant when motion is reduced, or when a drag or Close already slid the sheet out. */
export function shouldAnimateSheetClose(params: {
  reducedMotion: boolean;
  alreadyOffscreen: boolean;
}): boolean {
  return !params.reducedMotion && !params.alreadyOffscreen;
}

/** Start frame of the open motion; `null` keeps the current frame so a mid-close reopen never jumps. */
export function resolveSheetEntryFrame(params: {
  midClose: boolean;
  sheetHeight: number;
}): { translateY: number; backdropOpacity: number } | null {
  if (params.midClose) return null;
  return { translateY: Math.max(params.sheetHeight, 320), backdropOpacity: 0 };
}

/** Distance that puts the whole sheet below the viewport. */
export function computeSheetExitDistance(sheetHeight: number, viewportHeight: number): number {
  'worklet';
  return Math.max(sheetHeight, viewportHeight * 0.5, 320);
}
