import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type LayoutChangeEvent, PanResponder, Pressable, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';

import { triggerImpactLight } from '../../../lib/haptics';
import { runCardStyles as styles } from '../styles/run-card.styles';

import {
  isSidewaysDrag,
  type OpenSwipeRowTracker,
  shouldSettleOpen,
  SWIPE_ACTION_FALLBACK_WIDTH,
  swipeGestureOffsets,
  swipeRowOffset,
} from './swipe-to-archive-model';
import { SwipeArchiveAction } from './SwipeArchiveAction';

/**
 * Takes the touch from any button on the card once it moves sideways, so a swipe dropped before
 * the pan starts presses nothing. Native scrolling stays allowed.
 */
const { panHandlers: cancelPressOnSidewaysDrag } = PanResponder.create({
  onMoveShouldSetPanResponderCapture: (_event, { dx, dy }) => isSidewaysDrag(dx, dy),
  onShouldBlockNativeResponder: () => false,
});

const SETTLE_SPRING = { damping: 32, stiffness: 320, mass: 1, overshootClamping: true };

export interface SwipeToArchiveRowProps {
  runId: string;
  ticketOrPr: string;
  archiving: boolean;
  openRows: OpenSwipeRowTracker;
  onArchive: () => void;
  children: React.ReactNode;
}

function useSwipeToArchive(runId: string, openRows: OpenSwipeRowTracker) {
  const [open, setOpen] = useState(false);
  const translateX = useSharedValue(0);
  // Counts the runs this row has shown. A touch belongs to the one it went down on, so nothing it
  // does later, on either thread, reaches the next run.
  const generation = useRef(0);
  const rowGeneration = useSharedValue(0);
  const dragging = useSharedValue(false);
  const actionWidth = useSharedValue(SWIPE_ACTION_FALLBACK_WIDTH);
  const progress = useDerivedValue(() => -translateX.value / actionWidth.value);

  const row = useMemo(
    () => ({
      close: () => {
        dragging.value = false;
        translateX.value = withSpring(0, SETTLE_SPRING);
        setOpen(false);
      },
    }),
    [dragging, translateX],
  );

  const close = useCallback(() => {
    openRows.release(row);
    row.close();
  }, [openRows, row]);

  const claimRow = useCallback(
    (touched: number) => {
      if (touched === generation.current) openRows.claim(row);
    },
    [openRows, row],
  );

  const handleSettled = useCallback(
    (touched: number, nextOpen: boolean) => {
      if (touched !== generation.current) return;
      if (!nextOpen) {
        openRows.release(row);
        setOpen(false);
      } else if (openRows.isCurrent(row)) {
        setOpen(true);
        triggerImpactLight();
      } else {
        // Closed by a scroll or another row while this answer was on its way.
        row.close();
      }
    },
    [openRows, row],
  );

  // The list reuses this row for another run: start that run closed, without an animation.
  useLayoutEffect(() => {
    generation.current += 1;
    rowGeneration.value = generation.current;
    dragging.value = false;
    translateX.value = 0;
    setOpen(false);
    openRows.release(row);
  }, [dragging, openRows, row, rowGeneration, runId, translateX]);

  useEffect(() => () => openRows.release(row), [openRows, row]);

  const gesture = useSwipePan({
    open,
    translateX,
    actionWidth,
    dragging,
    rowGeneration,
    claimRow,
    handleSettled,
  });

  const handleActionLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width } = event.nativeEvent.layout;
      if (width > 0) actionWidth.value = width;
    },
    [actionWidth],
  );

  return { open, close, gesture, progress, translateX, handleActionLayout };
}

function useSwipePan({
  open,
  translateX,
  actionWidth,
  dragging,
  rowGeneration,
  claimRow,
  handleSettled,
}: {
  open: boolean;
  translateX: SharedValue<number>;
  actionWidth: SharedValue<number>;
  dragging: SharedValue<boolean>;
  rowGeneration: SharedValue<number>;
  claimRow: (touched: number) => void;
  handleSettled: (touched: number, nextOpen: boolean) => void;
}) {
  const startOffset = useSharedValue(0);
  const touchX = useSharedValue(0);
  const touchGeneration = useSharedValue(0);

  return useMemo(() => {
    const offsets = swipeGestureOffsets(open);
    return Gesture.Pan()
      .activeOffsetX(offsets.activeOffsetX)
      .failOffsetY(offsets.failOffsetY)
      .onBegin((event) => {
        'worklet';
        touchX.value = event.absoluteX;
        touchGeneration.value = rowGeneration.value;
      })
      .onStart(() => {
        'worklet';
        if (touchGeneration.value !== rowGeneration.value) return;
        dragging.value = true;
        startOffset.value = translateX.value;
        runOnJS(claimRow)(touchGeneration.value);
      })
      .onUpdate((event) => {
        'worklet';
        if (!dragging.value) return;
        translateX.value = swipeRowOffset(startOffset.value, event.translationX, actionWidth.value);
      })
      .onFinalize((event, success) => {
        'worklet';
        // A touch the list took, or a row closed or reused mid-drag, has nothing to settle.
        if (!dragging.value) return;
        dragging.value = false;
        const nextOpen = success
          ? shouldSettleOpen({
              wasOpen: open,
              startOffset: startOffset.value,
              translationX: event.translationX,
              travelX: event.absoluteX - touchX.value,
              velocityX: event.velocityX,
              actionWidth: actionWidth.value,
            })
          : open;
        translateX.value = withSpring(nextOpen ? -actionWidth.value : 0, SETTLE_SPRING);
        // A row that was open and stays open has nothing to announce.
        if (!open || !nextOpen) runOnJS(handleSettled)(touchGeneration.value, nextOpen);
      });
  }, [
    actionWidth,
    claimRow,
    dragging,
    handleSettled,
    open,
    rowGeneration,
    startOffset,
    touchGeneration,
    touchX,
    translateX,
  ]);
}

/** Run card that a deliberate left swipe slides aside to reveal Archive. */
export function SwipeToArchiveRow({
  runId,
  ticketOrPr,
  archiving,
  openRows,
  onArchive,
  children,
}: SwipeToArchiveRowProps) {
  const { open, close, gesture, progress, translateX, handleActionLayout } = useSwipeToArchive(
    runId,
    openRows,
  );
  const cardStyle = useAnimatedStyle(() => ({ transform: [{ translateX: translateX.value }] }));

  const handlePressArchive = useCallback(() => {
    triggerImpactLight();
    close();
    onArchive();
  }, [close, onArchive]);

  return (
    <GestureDetector gesture={gesture}>
      <View style={styles.swipeableContainer} collapsable={false} {...cancelPressOnSidewaysDrag}>
        <View
          style={styles.swipeArchiveSlot}
          pointerEvents={open ? 'auto' : 'none'}
          accessibilityElementsHidden={!open}
          importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
          onLayout={handleActionLayout}
        >
          <SwipeArchiveAction
            progress={progress}
            archiving={archiving}
            ticketOrPr={ticketOrPr}
            onPress={handlePressArchive}
          />
        </View>
        <Animated.View style={cardStyle}>
          <View
            accessibilityElementsHidden={open}
            importantForAccessibility={open ? 'no-hide-descendants' : 'auto'}
          >
            {children}
          </View>
          {open ? (
            // Covers the card and its buttons, so any tap on an open row only closes it.
            <Pressable
              testID={`companion-run-swipe-close-${runId}`}
              accessibilityRole="button"
              accessibilityLabel={`Hide archive action for run ${ticketOrPr}`}
              style={StyleSheet.absoluteFill}
              onPress={close}
            />
          ) : null}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
