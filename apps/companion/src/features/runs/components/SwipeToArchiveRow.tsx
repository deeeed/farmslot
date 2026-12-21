import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { type LayoutChangeEvent, Pressable, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';

import { triggerImpactLight } from '../../../lib/haptics';
import { runCardStyles as styles } from '../styles/run-card.styles';

import {
  type OpenSwipeRowTracker,
  shouldSettleOpen,
  SWIPE_ACTION_FALLBACK_WIDTH,
  swipeGestureOffsets,
  swipeRowOffset,
} from './swipe-to-archive-model';
import { SwipeArchiveAction } from './SwipeArchiveAction';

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
  const startOffset = useSharedValue(0);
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

  const claimRow = useCallback(() => openRows.claim(row), [openRows, row]);

  const handleSettled = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        openRows.release(row);
        setOpen(false);
      } else if (openRows.isCurrent(row)) {
        setOpen(true);
        triggerImpactLight();
      } else {
        // Closed or reused for another run while this answer was on its way from the UI thread.
        row.close();
      }
    },
    [openRows, row],
  );

  // The list reuses this row for another run: start that run closed, without an animation.
  useLayoutEffect(() => {
    dragging.value = false;
    translateX.value = 0;
    setOpen(false);
    openRows.release(row);
  }, [dragging, openRows, row, runId, translateX]);

  useEffect(() => () => openRows.release(row), [openRows, row]);

  const gesture = useMemo(() => {
    const offsets = swipeGestureOffsets(open);
    return Gesture.Pan()
      .activeOffsetX(offsets.activeOffsetX)
      .failOffsetY(offsets.failOffsetY)
      .onStart(() => {
        'worklet';
        dragging.value = true;
        startOffset.value = translateX.value;
        runOnJS(claimRow)();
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
              velocityX: event.velocityX,
              actionWidth: actionWidth.value,
            })
          : open;
        translateX.value = withSpring(nextOpen ? -actionWidth.value : 0, SETTLE_SPRING);
        // A row that was open and stays open has nothing to announce.
        if (!open || !nextOpen) runOnJS(handleSettled)(nextOpen);
      });
  }, [actionWidth, claimRow, dragging, handleSettled, open, startOffset, translateX]);

  const handleActionLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width } = event.nativeEvent.layout;
      if (width > 0) actionWidth.value = width;
    },
    [actionWidth],
  );

  return { open, close, gesture, progress, translateX, handleActionLayout };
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
      <View style={styles.swipeableContainer} collapsable={false}>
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
          {children}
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
