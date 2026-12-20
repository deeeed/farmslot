import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { triggerImpactLight, triggerSelectionHaptic } from '../lib/haptics';

import {
  BOTTOM_SHEET_SPRING_CONFIG,
  BOTTOM_SHEET_TIMING_DURATION_MS,
  canStartScrollDismiss,
  computeDragFrame,
  resolveMotionTransition,
  resolveSheetRelease,
} from './bottom-sheet-model';
import { computeSheetExitDistance } from './bottom-sheet-presence';
import {
  animateSheetExit,
  type SheetSharedValues,
  useSheetSharedValues,
  useSheetVisibilityMotion,
} from './use-bottom-sheet-lifecycle';

export interface BottomSheetGestureParams {
  visible: boolean;
  /** Open count of the sheet; names the close that `onCloseFinished` reports. */
  cycle: number;
  dismissible: boolean;
  bodyDragEnabled: boolean;
  onClose: () => void;
  /** The user started a close; `onClose` follows once the sheet has slid out. */
  onCloseStart?: () => void;
  /** The close of `cycle` reached its last frame. */
  onCloseFinished: (cycle: number) => void;
  viewportHeight: number;
  detentHeights: readonly number[];
  initialDetentIndex: number;
  reducedMotion: boolean;
}

function useSheetSettleWorklet(
  sv: SheetSharedValues,
  params: {
    hasDetents: boolean;
    detentHeights: readonly number[];
    viewportHeight: number;
    beginDismissOnJS: () => void;
    finishDismissOnJS: () => void;
  },
) {
  const { hasDetents, detentHeights, viewportHeight, beginDismissOnJS, finishDismissOnJS } = params;
  return useCallback(
    (translationY: number, velocityY: number) => {
      'worklet';
      const activeSheetHeight = hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value;
      const decision = resolveSheetRelease({
        translationY,
        velocityY,
        sheetHeight: activeSheetHeight,
        startHeight: sv.startHeightSV.value,
        startDetentIndex: sv.startDetentSV.value,
        detentHeights,
      });
      const transition = resolveMotionTransition(sv.reducedMotionSV.value);

      if (decision.action === 'dismiss') {
        runOnJS(triggerImpactLight)();
        runOnJS(beginDismissOnJS)();
        animateSheetExit(
          sv,
          computeSheetExitDistance(activeSheetHeight, viewportHeight),
          transition.useSpring,
          finishDismissOnJS,
        );
        return;
      }

      if (hasDetents && decision.detentIndex !== sv.currentDetentSV.value) {
        sv.currentDetentSV.value = decision.detentIndex;
        runOnJS(triggerSelectionHaptic)();
      }

      if (!transition.useSpring) {
        sv.translateY.value = 0;
        sv.backdropProgress.value = 1;
        if (decision.targetHeight !== null) sv.sheetHeightSV.value = decision.targetHeight;
        return;
      }

      sv.translateY.value = withSpring(0, BOTTOM_SHEET_SPRING_CONFIG);
      sv.backdropProgress.value = withTiming(1, { duration: transition.durationMs });
      if (decision.targetHeight !== null) {
        sv.sheetHeightSV.value = withSpring(decision.targetHeight, BOTTOM_SHEET_SPRING_CONFIG);
      }
    },
    [beginDismissOnJS, detentHeights, finishDismissOnJS, hasDetents, sv, viewportHeight],
  );
}

function useSheetRestoreWorklet(
  sv: SheetSharedValues,
  params: { hasDetents: boolean; detentHeights: readonly number[] },
) {
  const { hasDetents, detentHeights } = params;
  return useCallback(() => {
    'worklet';
    const transition = resolveMotionTransition(sv.reducedMotionSV.value);
    const maxIndex = Math.max(0, detentHeights.length - 1);
    const savedIndex = Math.min(Math.max(0, sv.startDetentSV.value), maxIndex);
    const targetHeight = hasDetents ? (detentHeights[savedIndex] ?? null) : null;
    if (!transition.useSpring) {
      sv.translateY.value = 0;
      sv.backdropProgress.value = 1;
      if (targetHeight !== null) sv.sheetHeightSV.value = targetHeight;
      return;
    }
    sv.translateY.value = withSpring(0, BOTTOM_SHEET_SPRING_CONFIG);
    sv.backdropProgress.value = withTiming(1, { duration: transition.durationMs });
    if (targetHeight !== null) {
      sv.sheetHeightSV.value = withSpring(targetHeight, BOTTOM_SHEET_SPRING_CONFIG);
    }
  }, [detentHeights, hasDetents, sv]);
}

function useHeaderPanGesture(
  sv: SheetSharedValues,
  params: {
    dismissible: boolean;
    hasDetents: boolean;
    detentHeights: readonly number[];
    settleAfterDrag: (translationY: number, velocityY: number) => void;
    restoreAfterCancel: () => void;
  },
) {
  const { dismissible, hasDetents, detentHeights, settleAfterDrag, restoreAfterCancel } = params;
  return useMemo(
    () =>
      Gesture.Pan()
        .enabled(dismissible)
        .activeOffsetY([-4, 4])
        .failOffsetX([-24, 24])
        .shouldCancelWhenOutside(false)
        .onBegin(() => {
          'worklet';
          if (sv.dismissingSV.value) return;
          sv.headerDragActiveSV.value = 0;
          sv.startHeightSV.value = hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value;
          sv.startDetentSV.value = sv.currentDetentSV.value;
        })
        .onStart(() => {
          'worklet';
          if (sv.dismissingSV.value) return;
          sv.headerDragActiveSV.value = 1;
        })
        .onUpdate((event) => {
          'worklet';
          if (sv.dismissingSV.value) return;
          const frame = computeDragFrame({
            translationY: event.translationY,
            sheetHeight: hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value,
            startHeight: sv.startHeightSV.value,
            detentHeights,
          });
          sv.translateY.value = frame.translateY;
          sv.backdropProgress.value = frame.backdropOpacity;
          if (frame.sheetHeight !== null) sv.sheetHeightSV.value = frame.sheetHeight;
        })
        .onEnd((event, success) => {
          'worklet';
          if (!sv.headerDragActiveSV.value || sv.dismissingSV.value) return;
          sv.headerDragActiveSV.value = 0;
          if (!success) {
            restoreAfterCancel();
            return;
          }
          settleAfterDrag(event.translationY, event.velocityY);
        })
        .onFinalize((_, success) => {
          'worklet';
          if (!success && sv.headerDragActiveSV.value && !sv.dismissingSV.value) {
            sv.headerDragActiveSV.value = 0;
            restoreAfterCancel();
          }
        }),
    [detentHeights, dismissible, hasDetents, restoreAfterCancel, settleAfterDrag, sv],
  );
}

function useBodyPanGesture(
  sv: SheetSharedValues,
  params: {
    dismissible: boolean;
    bodyDragEnabled: boolean;
    hasDetents: boolean;
    detentHeights: readonly number[];
    settleAfterDrag: (translationY: number, velocityY: number) => void;
    restoreAfterCancel: () => void;
  },
) {
  const {
    dismissible,
    bodyDragEnabled,
    hasDetents,
    detentHeights,
    settleAfterDrag,
    restoreAfterCancel,
  } = params;
  return useMemo(
    () =>
      Gesture.Pan()
        .enabled(dismissible && bodyDragEnabled)
        .activeOffsetY(10)
        .failOffsetY(-6)
        .failOffsetX([-20, 20])
        .shouldCancelWhenOutside(false)
        .onBegin(() => {
          'worklet';
          sv.bodyDragActiveSV.value = 0;
          sv.bodyDragStartYSV.value = 0;
          sv.startHeightSV.value = hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value;
          sv.startDetentSV.value = sv.currentDetentSV.value;
        })
        .onUpdate((event) => {
          'worklet';
          if (sv.dismissingSV.value) return;
          if (!sv.bodyDragActiveSV.value) {
            if (!canStartScrollDismiss(sv.scrollOffsetY.value, event.translationY)) return;
            sv.bodyDragActiveSV.value = 1;
            sv.bodyDragStartYSV.value = event.translationY;
          }
          const deltaY = Math.max(0, event.translationY - sv.bodyDragStartYSV.value);
          const frame = computeDragFrame({
            translationY: deltaY,
            sheetHeight: hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value,
            startHeight: sv.startHeightSV.value,
            detentHeights,
          });
          sv.translateY.value = frame.translateY;
          sv.backdropProgress.value = frame.backdropOpacity;
          if (frame.sheetHeight !== null) sv.sheetHeightSV.value = frame.sheetHeight;
        })
        .onEnd((event, success) => {
          'worklet';
          if (!sv.bodyDragActiveSV.value || sv.dismissingSV.value) return;
          sv.bodyDragActiveSV.value = 0;
          if (!success) {
            restoreAfterCancel();
            return;
          }
          const deltaY = Math.max(0, event.translationY - sv.bodyDragStartYSV.value);
          settleAfterDrag(deltaY, event.velocityY);
        })
        .onFinalize((_, success) => {
          'worklet';
          if (!success && sv.bodyDragActiveSV.value && !sv.dismissingSV.value) {
            sv.bodyDragActiveSV.value = 0;
            restoreAfterCancel();
          }
        }),
    [
      bodyDragEnabled,
      detentHeights,
      dismissible,
      hasDetents,
      restoreAfterCancel,
      settleAfterDrag,
      sv,
    ],
  );
}

/** Every dismissal the sheet starts itself: slide out first, then tell the owner once. */
function useSheetDismissal(
  sv: SheetSharedValues,
  params: {
    visible: boolean;
    dismissible: boolean;
    onClose: () => void;
    onCloseStart?: () => void;
    hasDetents: boolean;
    viewportHeight: number;
    reducedMotion: boolean;
  },
) {
  const { visible, dismissible, onClose, onCloseStart, hasDetents, viewportHeight, reducedMotion } =
    params;
  const [dismissing, setDismissing] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onCloseStartRef = useRef(onCloseStart);
  onCloseStartRef.current = onCloseStart;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const dismissCalledRef = useRef(false);

  // The header close that started the exit may carry its own handler; a drag falls back to `onClose`.
  const afterExitRef = useRef<(() => void) | null>(null);

  const beginDismissOnJS = useCallback(() => {
    if (!visibleRef.current || !dismissibleRef.current) return;
    setDismissing(true);
    onCloseStartRef.current?.();
  }, []);

  const finishDismissOnJS = useCallback(() => {
    if (dismissCalledRef.current || !visibleRef.current || !dismissibleRef.current) return;
    dismissCalledRef.current = true;
    const close = afterExitRef.current ?? onCloseRef.current;
    afterExitRef.current = null;
    close();
  }, []);

  const requestDismiss = useCallback(
    (afterExit?: () => void) => {
      // A locked sheet keeps its place, so an explicit Close only tells the owner.
      if (!visibleRef.current || !dismissibleRef.current) {
        if (visibleRef.current) afterExit?.();
        return;
      }
      if (dismissCalledRef.current || afterExitRef.current) return;
      afterExitRef.current = afterExit ?? onCloseRef.current;
      beginDismissOnJS();
      const sheetHeight = hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value;
      animateSheetExit(
        sv,
        computeSheetExitDistance(sheetHeight, viewportHeight),
        !reducedMotion,
        finishDismissOnJS,
      );
    },
    [beginDismissOnJS, finishDismissOnJS, hasDetents, reducedMotion, sv, viewportHeight],
  );

  // Closed, reopened or locked: whatever exit was under way no longer counts.
  useEffect(() => {
    afterExitRef.current = null;
    setDismissing(false);
  }, [visible, dismissible]);

  return { dismissing, dismissCalledRef, beginDismissOnJS, finishDismissOnJS, requestDismiss };
}

/** A sheet that becomes locked mid-drag or mid-exit returns to its place. */
function useRestoreWhenLocked(
  sv: SheetSharedValues,
  params: Pick<
    BottomSheetGestureParams,
    'visible' | 'dismissible' | 'detentHeights' | 'reducedMotion'
  > & { hasDetents: boolean; initialHeight: number },
) {
  const { visible, dismissible, detentHeights, reducedMotion, hasDetents, initialHeight } = params;
  useEffect(() => {
    if (!visible || dismissible) return;
    cancelAnimation(sv.translateY);
    cancelAnimation(sv.backdropProgress);
    cancelAnimation(sv.sheetHeightSV);
    sv.dismissingSV.value = 0;
    sv.headerDragActiveSV.value = 0;
    sv.bodyDragActiveSV.value = 0;
    sv.translateY.value = reducedMotion ? 0 : withSpring(0, BOTTOM_SHEET_SPRING_CONFIG);
    sv.backdropProgress.value = reducedMotion
      ? 1
      : withTiming(1, { duration: BOTTOM_SHEET_TIMING_DURATION_MS });
    if (hasDetents) {
      const savedIndex = Math.min(Math.max(0, sv.currentDetentSV.value), detentHeights.length - 1);
      const targetHeight = detentHeights[savedIndex] ?? initialHeight;
      sv.sheetHeightSV.value = reducedMotion
        ? targetHeight
        : withSpring(targetHeight, BOTTOM_SHEET_SPRING_CONFIG);
    }
  }, [detentHeights, dismissible, hasDetents, initialHeight, reducedMotion, sv, visible]);
}

export function useBottomSheetGestures({
  visible,
  cycle,
  dismissible,
  bodyDragEnabled,
  onClose,
  onCloseStart,
  onCloseFinished,
  viewportHeight,
  detentHeights,
  initialDetentIndex,
  reducedMotion,
}: BottomSheetGestureParams) {
  const hasDetents = detentHeights.length >= 2;
  const fallbackSheetHeight = Math.max(240, Math.round(viewportHeight * 0.6));
  const initialHeight = hasDetents
    ? (detentHeights[initialDetentIndex] ?? detentHeights[0] ?? fallbackSheetHeight)
    : fallbackSheetHeight;

  const sv = useSheetSharedValues(initialHeight, initialDetentIndex, reducedMotion);
  const { dismissing, dismissCalledRef, beginDismissOnJS, finishDismissOnJS, requestDismiss } =
    useSheetDismissal(sv, {
      visible,
      dismissible,
      onClose,
      onCloseStart,
      hasDetents,
      viewportHeight,
      reducedMotion,
    });
  useRestoreWhenLocked(sv, {
    visible,
    dismissible,
    detentHeights,
    reducedMotion,
    hasDetents,
    initialHeight,
  });
  useSheetVisibilityMotion(sv, {
    visible,
    cycle,
    viewportHeight,
    onCloseFinished,
    hasDetents,
    detentHeights,
    initialDetentIndex,
    initialHeight,
    reducedMotion,
    dismissCalledRef,
  });

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextHeight = event.nativeEvent.layout.height;
      if (nextHeight > 0 && !hasDetents) {
        sv.measuredHeightSV.value = nextHeight;
      }
    },
    [hasDetents, sv],
  );

  const settleAfterDrag = useSheetSettleWorklet(sv, {
    hasDetents,
    detentHeights,
    viewportHeight,
    beginDismissOnJS,
    finishDismissOnJS,
  });
  const restoreAfterCancel = useSheetRestoreWorklet(sv, { hasDetents, detentHeights });

  const headerPanGesture = useHeaderPanGesture(sv, {
    dismissible,
    hasDetents,
    detentHeights,
    settleAfterDrag,
    restoreAfterCancel,
  });
  const bodyPanGesture = useBodyPanGesture(sv, {
    dismissible,
    bodyDragEnabled,
    hasDetents,
    detentHeights,
    settleAfterDrag,
    restoreAfterCancel,
  });

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: sv.backdropProgress.value,
  }));

  const sheetAnimatedStyle = useAnimatedStyle(() =>
    hasDetents
      ? {
          height: sv.sheetHeightSV.value,
          transform: [{ translateY: sv.translateY.value }],
        }
      : {
          transform: [{ translateY: sv.translateY.value }],
        },
  );

  return {
    dismissing,
    requestDismiss,
    scrollOffsetY: sv.scrollOffsetY,
    headerPanGesture,
    bodyPanGesture,
    backdropAnimatedStyle,
    sheetAnimatedStyle,
    handleLayout,
  };
}
