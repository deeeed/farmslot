/**
 * Pure open/close lifecycle of one `<BottomSheet>`.
 *
 * `closing` keeps the sheet on screen while it slides out. `awaiting-dismiss` covers the gap between
 * hiding an iOS `<Modal>` and UIKit reporting it gone: presenting another modal earlier is refused.
 */
export type SheetPhase = 'closed' | 'open' | 'closing' | 'awaiting-dismiss';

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
      return state.phase === 'open' ? state : { ...state, phase: 'open', cycle: state.cycle + 1 };
    case 'close':
      return state.phase === 'open' ? { ...state, phase: 'closing' } : state;
    case 'close-finished':
      if (state.phase !== 'closing' || event.cycle !== state.cycle) return state;
      return event.awaitsNativeDismiss
        ? { ...state, phase: 'awaiting-dismiss' }
        : { ...state, phase: 'closed', dismissals: state.dismissals + 1 };
    case 'native-dismissed':
      return state.phase === 'awaiting-dismiss'
        ? { ...state, phase: 'closed', dismissals: state.dismissals + 1 }
        : state;
  }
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
