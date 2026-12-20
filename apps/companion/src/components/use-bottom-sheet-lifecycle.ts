import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AccessibilityInfo, BackHandler } from 'react-native';
import {
  cancelAnimation,
  runOnJS,
  type SharedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import {
  activeSheetRegistry,
  BOTTOM_SHEET_SPRING_CONFIG,
  BOTTOM_SHEET_TIMING_DURATION_MS,
  resolveMotionTransition,
} from './bottom-sheet-model';
import {
  computeSheetExitDistance,
  initialSheetPresence,
  isAwaitingNativeDismiss,
  reduceSheetPresence,
  resolveSheetEntryFrame,
  shouldAnimateSheetClose,
  wantsSheetOpen,
} from './bottom-sheet-presence';

/** Longest wait for UIKit's dismissal report, which normally follows within a frame or two. */
const NATIVE_DISMISS_TIMEOUT_MS = 1000;

export interface SheetSharedValues {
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

export function useReduceMotionPreference(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof AccessibilityInfo?.isReduceMotionEnabled !== 'function') return;
    let active = true;
    const sub =
      typeof AccessibilityInfo.addEventListener === 'function'
        ? AccessibilityInfo.addEventListener('reduceMotionChanged', (next) => {
            if (active) setReduced(Boolean(next));
          })
        : null;
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (active) setReduced(Boolean(value));
    });
    return () => {
      active = false;
      sub?.remove();
    };
  }, []);
  return reduced;
}

/** Keeps a sheet rendered until it has slid out, then reports its dismissal once. */
export function useSheetPresence(
  visible: boolean,
  onDismiss: (() => void) | undefined,
  nativeDismiss: boolean,
) {
  const [presence, dispatch] = useReducer(reduceSheetPresence, visible, initialSheetPresence);
  // Follow the owner during render, so a reopened sheet never paints one closed frame.
  if (visible !== wantsSheetOpen(presence.phase)) dispatch({ type: visible ? 'open' : 'close' });

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const reportedRef = useRef(presence.dismissals);
  useEffect(() => {
    if (reportedRef.current === presence.dismissals) return;
    reportedRef.current = presence.dismissals;
    onDismissRef.current?.();
  }, [presence.dismissals]);

  const finishClose = useCallback(
    (cycle: number) =>
      dispatch({ type: 'close-finished', cycle, awaitsNativeDismiss: nativeDismiss }),
    [nativeDismiss],
  );
  const handleNativeDismiss = useCallback(() => dispatch({ type: 'native-dismissed' }), []);
  const awaitingNative = isAwaitingNativeDismiss(presence.phase);
  useEffect(() => {
    if (!awaitingNative) return;
    const timer = setTimeout(handleNativeDismiss, NATIVE_DISMISS_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [awaitingNative, handleNativeDismiss]);
  return { phase: presence.phase, cycle: presence.cycle, finishClose, handleNativeDismiss };
}

/** Slides the sheet below the viewport and fades its backdrop, then runs `onFinish` on JS. */
export function animateSheetExit(
  sv: SheetSharedValues,
  exitDistance: number,
  animated: boolean,
  onFinish: () => void,
) {
  'worklet';
  sv.dismissingSV.value = 1;
  if (!animated) {
    sv.translateY.value = exitDistance;
    sv.backdropProgress.value = 0;
    runOnJS(onFinish)();
    return;
  }
  sv.backdropProgress.value = withTiming(0, { duration: BOTTOM_SHEET_TIMING_DURATION_MS });
  sv.translateY.value = withTiming(
    exitDistance,
    { duration: BOTTOM_SHEET_TIMING_DURATION_MS },
    (finished) => {
      if (finished) runOnJS(onFinish)();
    },
  );
}

export function useBottomSheetLifecycle(
  visible: boolean,
  present: boolean,
  dismissible: boolean,
  onClose: () => void,
) {
  const sheetIdRef = useRef<symbol | null>(null);
  if (!sheetIdRef.current) sheetIdRef.current = Symbol('bottom-sheet');

  // Registered until the sheet is gone, so nothing can present over one that is still leaving.
  useEffect(() => {
    if (!present || !sheetIdRef.current) return;
    return activeSheetRegistry.open(sheetIdRef.current);
  }, [present]);

  useEffect(() => {
    if (!visible || typeof BackHandler?.addEventListener !== 'function') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (dismissible) onClose();
      return true;
    });
    return () => subscription.remove();
  }, [dismissible, onClose, visible]);
}

export function useSheetSharedValues(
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

export function useSheetVisibilityMotion(
  sv: SheetSharedValues,
  params: {
    visible: boolean;
    cycle: number;
    viewportHeight: number;
    onCloseFinished: (cycle: number) => void;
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
    cycle,
    viewportHeight,
    onCloseFinished,
    hasDetents,
    detentHeights,
    initialDetentIndex,
    initialHeight,
    reducedMotion,
    dismissCalledRef,
  } = params;
  const wasVisibleRef = useRef(false);
  const closingCycleRef = useRef<number | null>(null);

  useEffect(() => {
    const justOpened = visible && !wasVisibleRef.current;
    const justClosed = !visible && wasVisibleRef.current;
    wasVisibleRef.current = visible;

    if (!visible) {
      if (!justClosed) return;
      cancelAnimation(sv.sheetHeightSV);
      sv.headerDragActiveSV.value = 0;
      sv.bodyDragActiveSV.value = 0;
      const animated = shouldAnimateSheetClose({
        reducedMotion,
        alreadyOffscreen: dismissCalledRef.current,
      });
      dismissCalledRef.current = false;
      closingCycleRef.current = cycle;
      const sheetHeight = hasDetents ? sv.sheetHeightSV.value : sv.measuredHeightSV.value;
      animateSheetExit(sv, computeSheetExitDistance(sheetHeight, viewportHeight), animated, () => {
        if (closingCycleRef.current === cycle) closingCycleRef.current = null;
        onCloseFinished(cycle);
      });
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

    const midClose = closingCycleRef.current !== null;
    closingCycleRef.current = null;
    dismissCalledRef.current = false;
    sv.dismissingSV.value = 0;
    if (!midClose) sv.scrollOffsetY.value = 0;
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

    const entry = resolveSheetEntryFrame({ midClose, sheetHeight: initialHeight });
    if (entry) {
      sv.translateY.value = entry.translateY;
      sv.backdropProgress.value = entry.backdropOpacity;
    }
    sv.translateY.value = withSpring(0, BOTTOM_SHEET_SPRING_CONFIG);
    sv.backdropProgress.value = withTiming(1, { duration: transition.durationMs });
  }, [
    cycle,
    detentHeights,
    dismissCalledRef,
    hasDetents,
    initialDetentIndex,
    initialHeight,
    onCloseFinished,
    reducedMotion,
    sv,
    viewportHeight,
    visible,
  ]);
}
