import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { LayoutChangeEvent } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import {
  cancelAnimation,
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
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

export interface BottomSheetGestureParams {
  visible: boolean;
  dismissible: boolean;
  bodyDragEnabled: boolean;
  onClose: () => void;
  viewportHeight: number;
  detentHeights: readonly number[];
  initialDetentIndex: number;
  reducedMotion: boolean;
}

interface SheetSharedValues {
  translateY: SharedValue<number>;
  backdropProgress: SharedValue<number>;
  sheetHeightSV: SharedValue<number>;
  measuredHeightSV: SharedValue<number>;
  currentDetentSV: SharedValue<number>;
  scrollOffsetY: SharedValue<number>;
  startHeightSV: SharedValue<number>;
  startDetentSV: SharedValue<number>;
  headerDragActiveSV: SharedValue<number>;
  bodyDragActiveSV: SharedValue<number>;
  bodyDragStartYSV: SharedValue<number>;
  dismissingSV: SharedValue<number>;
  reducedMotionSV: SharedValue<boolean>;
}

function useSheetSharedValues(
  initialHeight: number,
  initialDetentIndex: number,
  reducedMotion: boolean,
): SheetSharedValues {
  const translateY = useSharedValue(0);
  const backdropProgress = useSharedValue(1);
  const sheetHeightSV = useSharedValue(initialHeight);
  const measuredHeightSV = useSharedValue(initialHeight);
  const currentDetentSV = useSharedValue(initialDetentIndex);
  const scrollOffsetY = useSharedValue(0);
  const startHeightSV = useSharedValue(initialHeight);
  const startDetentSV = useSharedValue(initialDetentIndex);
  const headerDragActiveSV = useSharedValue(0);
  const bodyDragActiveSV = useSharedValue(0);
  const bodyDragStartYSV = useSharedValue(0);
  const dismissingSV = useSharedValue(0);
  const reducedMotionSV = useSharedValue(reducedMotion);

  useEffect(() => {
    reducedMotionSV.value = reducedMotion;
  }, [reducedMotion, reducedMotionSV]);

  return useMemo(
    () => ({
      translateY,
      backdropProgress,
      sheetHeightSV,
      measuredHeightSV,
      currentDetentSV,
      scrollOffsetY,
      startHeightSV,
      startDetentSV,
      headerDragActiveSV,
      bodyDragActiveSV,
      bodyDragStartYSV,
      dismissingSV,
      reducedMotionSV,
    }),
    [
      backdropProgress,
      bodyDragActiveSV,
      bodyDragStartYSV,
      currentDetentSV,
      dismissingSV,
      headerDragActiveSV,
      measuredHeightSV,
      reducedMotionSV,
      scrollOffsetY,
      sheetHeightSV,
      startDetentSV,
      startHeightSV,
      translateY,
    ],
  );
}

function useSheetSettleWorklet(
  sv: SheetSharedValues,
  params: {
    hasDetents: boolean;
    detentHeights: readonly number[];
    viewportHeight: number;
    finishDismissOnJS: () => void;
  },
) {
  const { hasDetents, detentHeights, viewportHeight, finishDismissOnJS } = params;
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
        sv.dismissingSV.value = 1;
        runOnJS(triggerImpactLight)();
        const exitDistance = Math.max(activeSheetHeight, viewportHeight * 0.5, 320);
        if (!transition.useSpring) {
          sv.translateY.value = exitDistance;
          sv.backdropProgress.value = 0;
          runOnJS(finishDismissOnJS)();
          return;
        }
        sv.backdropProgress.value = withTiming(0, { duration: transition.durationMs });
        sv.translateY.value = withTiming(
          exitDistance,
          { duration: BOTTOM_SHEET_TIMING_DURATION_MS },
          (finished) => {
            if (finished) runOnJS(finishDismissOnJS)();
          },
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
    [detentHeights, finishDismissOnJS, hasDetents, sv, viewportHeight],
  );
}

function useHeaderPanGesture(
  sv: SheetSharedValues,
  params: {
    dismissible: boolean;
    hasDetents: boolean;
    detentHeights: readonly number[];
    settleAfterDrag: (translationY: number, velocityY: number) => void;
  },
) {
  const { dismissible, hasDetents, detentHeights, settleAfterDrag } = params;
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
            settleAfterDrag(0, 0);
            return;
          }
          settleAfterDrag(event.translationY, event.velocityY);
        })
        .onFinalize((_, success) => {
          'worklet';
          if (!success && sv.headerDragActiveSV.value && !sv.dismissingSV.value) {
            sv.headerDragActiveSV.value = 0;
            settleAfterDrag(0, 0);
          }
        }),
    [detentHeights, dismissible, hasDetents, settleAfterDrag, sv],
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
  },
) {
  const { dismissible, bodyDragEnabled, hasDetents, detentHeights, settleAfterDrag } = params;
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
            settleAfterDrag(0, 0);
            return;
          }
          const deltaY = Math.max(0, event.translationY - sv.bodyDragStartYSV.value);
          settleAfterDrag(deltaY, event.velocityY);
        })
        .onFinalize((_, success) => {
          'worklet';
          if (!success && sv.bodyDragActiveSV.value && !sv.dismissingSV.value) {
            sv.bodyDragActiveSV.value = 0;
            settleAfterDrag(0, 0);
          }
        }),
    [bodyDragEnabled, detentHeights, dismissible, hasDetents, settleAfterDrag, sv],
  );
}

function useSheetVisibilityMotion(
  sv: SheetSharedValues,
  params: {
    visible: boolean;
    hasDetents: boolean;
    detentHeights: readonly number[];
    initialDetentIndex: number;
    initialHeight: number;
    reducedMotion: boolean;
    dismissCalledRef: React.MutableRefObject<boolean>;
  },
) {
  const {
    visible,
    hasDetents,
    detentHeights,
    initialDetentIndex,
    initialHeight,
    reducedMotion,
    dismissCalledRef,
  } = params;
  const wasVisibleRef = useRef(false);

  useEffect(() => {
    const justOpened = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;

    if (!visible) {
      cancelAnimation(sv.translateY);
      cancelAnimation(sv.backdropProgress);
      cancelAnimation(sv.sheetHeightSV);
      dismissCalledRef.current = false;
      sv.dismissingSV.value = 0;
      sv.headerDragActiveSV.value = 0;
      sv.bodyDragActiveSV.value = 0;
      return;
    }

    if (!justOpened) {
      if (hasDetents) {
        const clampedIndex = Math.min(sv.currentDetentSV.value, detentHeights.length - 1);
        const nextHeight = detentHeights[clampedIndex] ?? initialHeight;
        sv.sheetHeightSV.value = reducedMotion
          ? nextHeight
          : withTiming(nextHeight, { duration: BOTTOM_SHEET_TIMING_DURATION_MS });
        sv.measuredHeightSV.value = nextHeight;
      }
      return;
    }

    dismissCalledRef.current = false;
    sv.dismissingSV.value = 0;
    sv.scrollOffsetY.value = 0;
    sv.currentDetentSV.value = initialDetentIndex;
    if (hasDetents) {
      sv.sheetHeightSV.value = initialHeight;
      sv.measuredHeightSV.value = initialHeight;
    }

    const transition = resolveMotionTransition(reducedMotion);
    if (!transition.useSpring) {
      sv.translateY.value = 0;
      sv.backdropProgress.value = 1;
      return;
    }

    sv.translateY.value = Math.max(initialHeight, 320);
    sv.backdropProgress.value = 0;
    sv.translateY.value = withSpring(0, BOTTOM_SHEET_SPRING_CONFIG);
    sv.backdropProgress.value = withTiming(1, { duration: transition.durationMs });
  }, [
    detentHeights,
    dismissCalledRef,
    hasDetents,
    initialDetentIndex,
    initialHeight,
    reducedMotion,
    sv,
    visible,
  ]);
}

export function useBottomSheetGestures({
  visible,
  dismissible,
  bodyDragEnabled,
  onClose,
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
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissCalledRef = useRef(false);

  const finishDismissOnJS = useCallback(() => {
    if (dismissCalledRef.current) return;
    dismissCalledRef.current = true;
    onCloseRef.current();
  }, []);

  useSheetVisibilityMotion(sv, {
    visible,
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
    finishDismissOnJS,
  });

  const headerPanGesture = useHeaderPanGesture(sv, {
    dismissible,
    hasDetents,
    detentHeights,
    settleAfterDrag,
  });
  const bodyPanGesture = useBodyPanGesture(sv, {
    dismissible,
    bodyDragEnabled,
    hasDetents,
    detentHeights,
    settleAfterDrag,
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
    scrollOffsetY: sv.scrollOffsetY,
    headerPanGesture,
    bodyPanGesture,
    backdropAnimatedStyle,
    sheetAnimatedStyle,
    handleLayout,
  };
}
