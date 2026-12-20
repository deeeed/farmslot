import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyUpwardResistance,
  BOTTOM_SHEET_DEFAULT_DETENTS,
  BOTTOM_SHEET_DISMISS_MAX_DISTANCE,
  BOTTOM_SHEET_DISMISS_VELOCITY_Y,
  BOTTOM_SHEET_TIMING_DURATION_MS,
  canStartScrollDismiss,
  computeBackdropOpacity,
  computeDetentHeights,
  computeDismissThreshold,
  computeDragFrame,
  createActiveSheetRegistry,
  resolveMotionTransition,
  resolveSheetRelease,
  shouldDismissSheet,
  shouldHideFloatingQuickActions,
} from './bottom-sheet-model';
import {
  awaitsNativeDismiss,
  computeSheetExitDistance,
  followOwner,
  initialSheetPresence,
  isAwaitingNativeDismiss,
  isSheetOnScreen,
  reduceSheetPresence,
  resolveSheetEntryFrame,
  type SheetPresence,
  type SheetPresenceEvent,
  shouldAnimateSheetClose,
  wantsSheetOpen,
} from './bottom-sheet-presence';

test('computeDismissThreshold uses min(25% sheet height, 140px)', () => {
  assert.equal(computeDismissThreshold(360), 90);
  assert.equal(computeDismissThreshold(560), 140);
  assert.equal(computeDismissThreshold(800), BOTTOM_SHEET_DISMISS_MAX_DISTANCE);
  assert.equal(computeDismissThreshold(0), BOTTOM_SHEET_DISMISS_MAX_DISTANCE);
  assert.equal(computeDismissThreshold(Number.NaN), BOTTOM_SHEET_DISMISS_MAX_DISTANCE);
});

test('shouldDismissSheet triggers strictly above velocityY 600 or distance threshold', () => {
  // Velocity boundary (600 does not dismiss; 601 dismisses even at tiny drag distance)
  assert.equal(shouldDismissSheet({ translationY: 10, velocityY: 600, sheetHeight: 500 }), false);
  assert.equal(
    shouldDismissSheet({
      translationY: 10,
      velocityY: BOTTOM_SHEET_DISMISS_VELOCITY_Y + 1,
      sheetHeight: 500,
    }),
    true,
  );

  // Short sheet (360px -> 25% = 90px)
  assert.equal(shouldDismissSheet({ translationY: 90, velocityY: 0, sheetHeight: 360 }), false);
  assert.equal(shouldDismissSheet({ translationY: 91, velocityY: 0, sheetHeight: 360 }), true);

  // Tall sheet (720px -> capped at 140px)
  assert.equal(shouldDismissSheet({ translationY: 140, velocityY: 0, sheetHeight: 720 }), false);
  assert.equal(shouldDismissSheet({ translationY: 141, velocityY: 0, sheetHeight: 720 }), true);

  // Upward drag never dismisses
  assert.equal(
    shouldDismissSheet({ translationY: -180, velocityY: -900, sheetHeight: 600 }),
    false,
  );
});

test('computeDetentHeights converts 60% / 88% detents into sorted viewport pixel heights', () => {
  assert.deepEqual(computeDetentHeights(1000, BOTTOM_SHEET_DEFAULT_DETENTS), [600, 880]);
  assert.deepEqual(computeDetentHeights(800, [0.88, 0.6]), [480, 704]);
  assert.deepEqual(computeDetentHeights(800), []);
  assert.deepEqual(computeDetentHeights(0, BOTTOM_SHEET_DEFAULT_DETENTS), []);
});

test('computeDragFrame binds backdrop opacity 1:1 to drag progress and resists upward pull', () => {
  // Single-detent downward drag fades backdrop linearly
  const half = computeDragFrame({
    translationY: 200,
    sheetHeight: 400,
    startHeight: 400,
    detentHeights: [],
  });
  assert.equal(half.translateY, 200);
  assert.equal(half.sheetHeight, null);
  assert.equal(half.backdropOpacity, 0.5);

  // Upward drag applies rubber-band resistance and keeps backdrop opaque
  const upward = computeDragFrame({
    translationY: -100,
    sheetHeight: 400,
    startHeight: 400,
    detentHeights: [],
  });
  assert.equal(upward.translateY, applyUpwardResistance(-100));
  assert.ok(upward.translateY < 0 && upward.translateY > -30);
  assert.equal(upward.backdropOpacity, 1);

  // 2-detent drag between 88% (704) and 60% (480) adjusts sheet height with opaque backdrop
  const between = computeDragFrame({
    translationY: 104,
    sheetHeight: 704,
    startHeight: 704,
    detentHeights: [480, 704],
  });
  assert.equal(between.sheetHeight, 600);
  assert.equal(between.translateY, 0);
  assert.equal(between.backdropOpacity, 1);

  // Dragging below lower detent (480) switches to translateY pull-to-dismiss + backdrop fade
  const belowLow = computeDragFrame({
    translationY: 120,
    sheetHeight: 480,
    startHeight: 480,
    detentHeights: [480, 704],
  });
  assert.equal(belowLow.sheetHeight, 480);
  assert.equal(belowLow.translateY, 120);
  assert.equal(belowLow.backdropOpacity, 0.75);
});

test('resolveSheetRelease handles 2-detent snap targets and dismiss thresholds', () => {
  const detents = [480, 704]; // 60% / 88% of 800px

  // Small downward drag from 88% stays at 88%
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 60,
      velocityY: 100,
      sheetHeight: 644,
      startHeight: 704,
      startDetentIndex: 1,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 1, targetHeight: 704 },
  );

  // Past midpoint (592px) from 88% snaps to 60%
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 150,
      velocityY: 120,
      sheetHeight: 554,
      startHeight: 704,
      startDetentIndex: 1,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 0, targetHeight: 480 },
  );

  // Fast downward flick from 88% snaps down to 60%
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 50,
      velocityY: 750,
      sheetHeight: 654,
      startHeight: 704,
      startDetentIndex: 1,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 0, targetHeight: 480 },
  );

  // Fast downward flick from 60% dismisses
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 20,
      velocityY: 650,
      sheetHeight: 480,
      startHeight: 480,
      startDetentIndex: 0,
      detentHeights: detents,
    }),
    { action: 'dismiss' },
  );

  // Dragging below 60% past min(25% * 480 = 120, 140) dismisses
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 121,
      velocityY: 0,
      sheetHeight: 480,
      startHeight: 480,
      startDetentIndex: 0,
      detentHeights: detents,
    }),
    { action: 'dismiss' },
  );

  // Dragging below 60% within threshold snaps back to 60%
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 80,
      velocityY: 0,
      sheetHeight: 480,
      startHeight: 480,
      startDetentIndex: 0,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 0, targetHeight: 480 },
  );

  // Fast upward flick from 60% expands to 88%
  assert.deepEqual(
    resolveSheetRelease({
      translationY: -40,
      velocityY: -700,
      sheetHeight: 520,
      startHeight: 480,
      startDetentIndex: 0,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 1, targetHeight: 704 },
  );

  // Canceled drag recovery (0 delta / 0 velocity) restores the original detent without dismissing
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 0,
      velocityY: 0,
      sheetHeight: 540,
      startHeight: 704,
      startDetentIndex: 1,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 1, targetHeight: 704 },
  );
  assert.deepEqual(
    resolveSheetRelease({
      translationY: 0,
      velocityY: 0,
      sheetHeight: 420,
      startHeight: 480,
      startDetentIndex: 0,
      detentHeights: detents,
    }),
    { action: 'snap', detentIndex: 0, targetHeight: 480 },
  );

  // Detents computed from keyboard-reduced available height stay within that height
  const keyboardDetents = computeDetentHeights(460, BOTTOM_SHEET_DEFAULT_DETENTS);
  assert.deepEqual(keyboardDetents, [276, 405]);
  assert.ok(keyboardDetents[1]! <= 460);
});

test('canStartScrollDismiss only allows downward pull when nested scrollOffset <= 0', () => {
  assert.equal(canStartScrollDismiss(0, 12), true);
  assert.equal(canStartScrollDismiss(-4, 12), true);
  assert.equal(canStartScrollDismiss(1, 12), false);
  assert.equal(canStartScrollDismiss(40, 24), false);
  assert.equal(canStartScrollDismiss(0, 0), false);
  assert.equal(canStartScrollDismiss(0, -10), false);
});

test('computeBackdropOpacity clamps drag progress and supports maxOpacity scaling', () => {
  assert.equal(computeBackdropOpacity({ dragY: -20, sheetHeight: 400 }), 1);
  assert.equal(computeBackdropOpacity({ dragY: 0, sheetHeight: 400 }), 1);
  assert.ok(
    Math.abs(computeBackdropOpacity({ dragY: 100, sheetHeight: 400, maxOpacity: 0.8 }) - 0.6) <
      1e-9,
  );
  assert.equal(computeBackdropOpacity({ dragY: 500, sheetHeight: 400 }), 0);
});

test('resolveMotionTransition honors OS reduced-motion preference', () => {
  assert.deepEqual(resolveMotionTransition(true), {
    mode: 'instant',
    durationMs: 0,
    useSpring: false,
  });
  assert.deepEqual(resolveMotionTransition(false), {
    mode: 'spring',
    durationMs: BOTTOM_SHEET_TIMING_DURATION_MS,
    useSpring: true,
  });
});

test('activeSheetRegistry and shouldHideFloatingQuickActions handle nested and concurrent sheets', () => {
  const registry = createActiveSheetRegistry();
  const observedCounts: number[] = [];
  const unsubscribe = registry.subscribe(() => observedCounts.push(registry.getCount()));

  const inspectorSheet = Symbol('slot-inspector');
  const reasonSheet = Symbol('reason-sheet');

  assert.equal(registry.getCount(), 0);
  assert.equal(
    shouldHideFloatingQuickActions({ selfOpen: false, activeSheetCount: registry.getCount() }),
    false,
  );

  // Open SlotInspectorSheet -> count=1 -> FAB hides
  const releaseInspector = registry.open(inspectorSheet);
  assert.equal(registry.getCount(), 1);
  assert.equal(
    shouldHideFloatingQuickActions({ selfOpen: false, activeSheetCount: registry.getCount() }),
    true,
  );

  // Opening same id again is idempotent (no duplicate count or notification)
  registry.open(inspectorSheet);
  assert.equal(registry.getCount(), 1);

  // Open nested/concurrent ReasonSheet -> count=2 -> FAB remains hidden
  const releaseReason = registry.open(reasonSheet);
  assert.equal(registry.getCount(), 2);
  assert.equal(
    shouldHideFloatingQuickActions({ selfOpen: false, activeSheetCount: registry.getCount() }),
    true,
  );

  // Close inner ReasonSheet -> count=1 -> FAB MUST stay hidden while SlotInspectorSheet is open
  releaseReason();
  // Repeated release is idempotent and never drives count negative
  releaseReason();
  assert.equal(registry.getCount(), 1);
  assert.equal(
    shouldHideFloatingQuickActions({ selfOpen: false, activeSheetCount: registry.getCount() }),
    true,
  );

  // Close SlotInspectorSheet -> count=0 -> FAB restores cleanly
  releaseInspector();
  releaseInspector();
  assert.equal(registry.getCount(), 0);
  assert.equal(
    shouldHideFloatingQuickActions({ selfOpen: false, activeSheetCount: registry.getCount() }),
    false,
  );

  // Self-open FAB overlay also hides the floating button even if external count is 0
  assert.equal(shouldHideFloatingQuickActions({ selfOpen: true, activeSheetCount: 0 }), true);

  assert.deepEqual(observedCounts, [1, 2, 1, 0]);
  unsubscribe();
});

const play = (from: SheetPresence, ...events: SheetPresenceEvent[]) =>
  events.reduce(reduceSheetPresence, from);
const finish = (cycle: number, awaitsNativeDismiss = false): SheetPresenceEvent => ({
  type: 'close-finished',
  cycle,
  awaitsNativeDismiss,
});

test('a closed sheet slides out on screen, then reports one dismissal', () => {
  const open = play(initialSheetPresence(false), { type: 'open' });
  assert.deepEqual(open, { phase: 'open', cycle: 1, dismissals: 0 });

  const closing = play(open, { type: 'close' });
  assert.equal(closing.phase, 'closing');
  assert.equal(isSheetOnScreen(closing.phase), true, 'content stays up while it slides out');
  assert.equal(closing.dismissals, 0, 'onDismiss waits for the exit');

  const closed = play(closing, finish(1));
  assert.deepEqual(closed, { phase: 'closed', cycle: 1, dismissals: 1 });
  assert.equal(isSheetOnScreen(closed.phase), false);
  assert.equal(play(closed, finish(1), { type: 'native-dismissed' }), closed, 'fires once');
});

test('iOS holds onDismiss until UIKit reports the modal gone', () => {
  const ios = { platform: 'ios', presentation: 'modal', hasOnDismiss: true } as const;
  assert.equal(awaitsNativeDismiss(ios), true);
  assert.equal(awaitsNativeDismiss({ ...ios, platform: 'android' }), false);
  assert.equal(awaitsNativeDismiss({ ...ios, platform: 'web' }), false);
  assert.equal(awaitsNativeDismiss({ ...ios, presentation: 'overlay' }), false);
  // Without a listener the Modal unmounts, so no native event would ever arrive.
  assert.equal(awaitsNativeDismiss({ ...ios, hasOnDismiss: false }), false);

  const hidden = play(initialSheetPresence(true), { type: 'close' }, finish(0, true));
  assert.deepEqual(hidden, { phase: 'awaiting-dismiss', cycle: 0, dismissals: 0 });
  assert.equal(isSheetOnScreen(hidden.phase), false, 'the Modal hides so UIKit can dismiss it');
  assert.equal(play(hidden, { type: 'native-dismissed' }).dismissals, 1);
});

test('a rapid reopen ignores the late end of the earlier close', () => {
  const reopened = play(initialSheetPresence(true), { type: 'close' }, { type: 'open' });
  assert.deepEqual(reopened, { phase: 'open', cycle: 1, dismissals: 0 });
  assert.equal(play(reopened, finish(0)), reopened, 'a stale finish cannot hide it');
  const closingAgain = play(reopened, { type: 'close' });
  assert.equal(play(closingAgain, finish(0)), closingAgain, 'nor end the second close early');
  assert.equal(play(closingAgain, finish(1)).dismissals, 1);

  // Reopened between hiding and UIKit's report: nothing is presented until the old modal is gone.
  const hidden = play(initialSheetPresence(true), { type: 'close' }, finish(0, true));
  const queued = play(hidden, { type: 'open' });
  assert.deepEqual(queued, { phase: 'reopening', cycle: 0, dismissals: 0 });
  assert.equal(isSheetOnScreen(queued.phase), false);
  assert.equal(wantsSheetOpen(queued.phase), true);
  assert.equal(isAwaitingNativeDismiss(queued.phase), true);
  assert.equal(play(queued, { type: 'open' }), queued);
  // The report settles in one render against what the owner wants by then.
  const settle = (state: SheetPresence, visible: boolean): SheetPresence => {
    const event = followOwner(state.phase, visible);
    return event ? settle(reduceSheetPresence(state, event), visible) : state;
  };
  const reported = play(queued, { type: 'native-dismissed' });
  assert.deepEqual(
    settle(reported, false),
    { phase: 'closed', cycle: 0, dismissals: 1 },
    'closed in the same render: it never opened, so no exit is left to wait for',
  );
  const reopenedLate = settle(reported, true);
  assert.deepEqual(reopenedLate, { phase: 'open', cycle: 1, dismissals: 0 });
  // The owed onDismiss follows the next close, exactly once.
  const dismissed = play(
    reopenedLate,
    { type: 'close' },
    finish(1, true),
    { type: 'native-dismissed' },
    { type: 'native-dismissed' },
  );
  assert.deepEqual(dismissed, { phase: 'closed', cycle: 1, dismissals: 1 });
  // Closed again while still queued: back to waiting, then one dismissal.
  assert.deepEqual(play(queued, { type: 'close' }), hidden);

  assert.equal(resolveSheetEntryFrame({ midClose: true, sheetHeight: 600 }), null, 'no jump');
  assert.deepEqual(resolveSheetEntryFrame({ midClose: false, sheetHeight: 600 }), {
    translateY: 600,
    backdropOpacity: 0,
  });
});

test('closing animates unless motion is reduced or the sheet already slid out', () => {
  const close = { reducedMotion: false, alreadyOffscreen: false };
  assert.equal(shouldAnimateSheetClose(close), true);
  assert.equal(shouldAnimateSheetClose({ ...close, reducedMotion: true }), false);
  assert.equal(shouldAnimateSheetClose({ ...close, alreadyOffscreen: true }), false);
  assert.equal(computeSheetExitDistance(700, 812), 700);
  assert.equal(computeSheetExitDistance(120, 812), 406);
  assert.equal(computeSheetExitDistance(120, 400), 320);
});
