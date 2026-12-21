/** Vertical travel that hands the touch to the list before the swipe can start. */
export const SWIPE_FAIL_OFFSET_Y = 10;
/** Leftward travel a closed row needs before it follows the finger. */
export const SWIPE_OPEN_ACTIVATION_X = 36;
/** Rightward travel that closes an open row. */
export const SWIPE_CLOSE_DISTANCE = 16;
/** Android reports positions as rounded floats, so 16dp of travel can read as slightly less. */
const TRAVEL_ROUNDING = 0.01;
/** An offset no finger reaches, so that direction never starts the swipe. */
const UNREACHABLE_OFFSET_X = 9999;

/** Used until the action reports its own width. */
export const SWIPE_ACTION_FALLBACK_WIDTH = 84;
const OPEN_RATIO = 0.6;
const OPEN_MAX_DISTANCE = 56;
const VELOCITY_PROJECTION_S = 0.05;
/** A flick alone cannot replace travel: velocity adds at most this much. */
const VELOCITY_PROJECTION_MAX = 12;

/** Sideways travel past which a touch on the card can no longer press anything. */
const PRESS_SLOP_X = 12;

export interface SwipeGestureOffsets {
  activeOffsetX: [start: number, end: number];
  failOffsetY: [start: number, end: number];
}

export function swipeGestureOffsets(open: boolean): SwipeGestureOffsets {
  return {
    // The recognizer starts strictly past its offset, so it must be under way at the close distance.
    activeOffsetX: open
      ? [-UNREACHABLE_OFFSET_X, SWIPE_CLOSE_DISTANCE - 1]
      : [-SWIPE_OPEN_ACTIVATION_X, UNREACHABLE_OFFSET_X],
    failOffsetY: [-SWIPE_FAIL_OFFSET_Y, SWIPE_FAIL_OFFSET_Y],
  };
}

/** Row offset under the finger: never right of closed, never past the action. */
export function swipeRowOffset(
  startOffset: number,
  translationX: number,
  actionWidth: number,
): number {
  'worklet';
  return Math.min(0, Math.max(-actionWidth, startOffset + translationX));
}

/** Whether the row rests open once the finger lifts. */
export function shouldSettleOpen({
  wasOpen,
  startOffset,
  translationX,
  travelX,
  velocityX,
  actionWidth,
}: {
  wasOpen: boolean;
  startOffset: number;
  /** Travel since the swipe started; the recognizer restarts it at zero there. */
  translationX: number;
  /** Travel since the finger touched the card. */
  travelX: number;
  velocityX: number;
  actionWidth: number;
}): boolean {
  'worklet';
  if (wasOpen) return travelX < SWIPE_CLOSE_DISTANCE - TRAVEL_ROUNDING;
  const projection = Math.min(
    VELOCITY_PROJECTION_MAX,
    Math.max(-VELOCITY_PROJECTION_MAX, velocityX * VELOCITY_PROJECTION_S),
  );
  const revealed = -(swipeRowOffset(startOffset, translationX, actionWidth) + projection);
  return revealed >= Math.min(actionWidth * OPEN_RATIO, OPEN_MAX_DISTANCE);
}

/** A sideways drag, so lifting the finger must not press the card or a button on it. */
export function isSidewaysDrag(dx: number, dy: number): boolean {
  return Math.abs(dx) > PRESS_SLOP_X && Math.abs(dx) > Math.abs(dy);
}

export interface OpenSwipeRow {
  close: () => void;
}

export interface OpenSwipeRowTracker {
  /** Makes `row` the open one and closes the previous one. */
  claim: (row: OpenSwipeRow) => void;
  release: (row: OpenSwipeRow) => void;
  isCurrent: (row: OpenSwipeRow) => boolean;
  closeOpenRow: () => void;
}

/** Keeps at most one row of a list open. */
export function createOpenSwipeRowTracker(): OpenSwipeRowTracker {
  let current: OpenSwipeRow | null = null;
  const closeOpenRow = () => {
    const row = current;
    current = null;
    row?.close();
  };
  return {
    claim: (row) => {
      if (current === row) return;
      closeOpenRow();
      current = row;
    },
    release: (row) => {
      if (current === row) current = null;
    },
    isCurrent: (row) => current === row,
    closeOpenRow,
  };
}
