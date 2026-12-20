import React, { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  ScrollView,
  type ScrollViewInstance,
  type ScrollViewProps,
} from 'react-native';
import { Gesture, GestureDetector, type GestureType } from 'react-native-gesture-handler';
import type { SharedValue } from 'react-native-reanimated';

export interface BottomSheetScrollContextValue {
  scrollOffsetY: SharedValue<number>;
  bodyPanGesture: GestureType;
  registerScrollable: () => () => void;
}

export const BottomSheetScrollContext = createContext<BottomSheetScrollContextValue | null>(null);

/** Hooks a nested `<ScrollView>` into the enclosing `<BottomSheet>`'s pull-to-dismiss gesture. */
export function useBottomSheetScrollProps(
  externalOnScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void,
) {
  const ctx = useContext(BottomSheetScrollContext);
  const registerScrollable = ctx?.registerScrollable;
  useEffect(() => registerScrollable?.(), [registerScrollable]);
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (ctx) {
        ctx.scrollOffsetY.value = event.nativeEvent.contentOffset.y;
      }
      externalOnScroll?.(event);
    },
    [ctx, externalOnScroll],
  );
  return {
    onScroll,
    scrollEventThrottle: 16 as const,
    scrollGesture: ctx?.bodyPanGesture ?? null,
  };
}

/** ScrollView wired into the parent `<BottomSheet>` for downward pull-to-dismiss when `scrollOffset <= 0`. */
export const BottomSheetScrollView = React.forwardRef<ScrollViewInstance, ScrollViewProps>(
  function BottomSheetScrollView({ onScroll, bounces, ...rest }, ref) {
    const {
      onScroll: handleScroll,
      scrollEventThrottle,
      scrollGesture,
    } = useBottomSheetScrollProps(onScroll);
    const nativeGesture = useMemo(
      () =>
        scrollGesture ? Gesture.Native().simultaneousWithExternalGesture(scrollGesture) : null,
      [scrollGesture],
    );
    const scrollElement = (
      <ScrollView
        ref={ref}
        bounces={bounces ?? false}
        scrollEventThrottle={scrollEventThrottle}
        onScroll={handleScroll}
        {...rest}
      />
    );
    if (!nativeGesture) return scrollElement;
    return <GestureDetector gesture={nativeGesture}>{scrollElement}</GestureDetector>;
  },
);
