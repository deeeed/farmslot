import { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, BackHandler } from 'react-native';
import {
  cancelAnimation,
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

export function useBottomSheetLifecycle(
  visible: boolean,
  dismissible: boolean,
  onClose: () => void,
) {
  const sheetIdRef = useRef<symbol | null>(null);
  if (!sheetIdRef.current) sheetIdRef.current = Symbol('bottom-sheet');

  useEffect(() => {
    if (!visible || !sheetIdRef.current) return;
    return activeSheetRegistry.open(sheetIdRef.current);
  }, [visible]);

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
