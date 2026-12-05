import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { type LayoutChangeEvent, Platform, StyleSheet, View } from 'react-native';
import Animated, {
  type SharedValue,
  useAnimatedProps,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, floatingCopilotGutter, radii, spacing } from '../lib/theme';

import { ScalePressable } from './ui/ScalePressable';
import {
  SCROLL_JUMP_BOTTOM_THRESHOLD,
  SCROLL_JUMP_TOP_THRESHOLD,
  shouldShowScrollBottom,
  shouldShowScrollTop,
} from './scroll-jump-model';

export interface ScrollJumpTrackingState {
  scrollY: SharedValue<number>;
  contentHeight: SharedValue<number>;
  viewportHeight: SharedValue<number>;
  scrollHandler: ReturnType<typeof useAnimatedScrollHandler>;
  onContentSizeChange: (_width: number, height: number) => void;
  onLayout: (event: LayoutChangeEvent) => void;
  reset: () => void;
}

/**
 * Lightweight UI-thread scroll tracker for screens that want `ScrollJumpControls`
 * without mounting `CollapsibleHeaderBar`.
 */
export function useScrollJumpTracking(): ScrollJumpTrackingState {
  const scrollY = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const viewportHeight = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
      contentHeight.value = event.contentSize.height;
      viewportHeight.value = event.layoutMeasurement.height;
    },
  });

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (Number.isFinite(height) && height >= 0) {
        contentHeight.value = height;
      }
    },
    [contentHeight],
  );

  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (Number.isFinite(height) && height >= 0) {
        viewportHeight.value = height;
      }
    },
    [viewportHeight],
  );

  const reset = useCallback(() => {
    scrollY.value = 0;
  }, [scrollY]);

  return {
    scrollY,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    reset,
  };
}

export interface ScrollJumpControlsProps {
  scrollY: SharedValue<number>;
  contentHeight?: SharedValue<number>;
  viewportHeight?: SharedValue<number>;
  onScrollToTop: () => void;
  onScrollToBottom?: () => void;
  topThreshold?: number;
  bottomThreshold?: number;
  /**
   * Set true on tab scenes where React Navigation's tab bar already accounts for `insets.bottom`,
   * avoiding double-counting the bottom inset and lifting the stack cleanly above the Co-Pilot FAB.
   */
  hasTabBar?: boolean;
  /** Optional explicit bottom clearance override in points. */
  bottomOffset?: number;
}

const ANIM_DURATION_MS = 150;
// On tab scenes the global Co-Pilot FAB rests ~38–86pt above the tab bar on the right edge;
// lifting jump pills to 96pt clears the FAB with zero overlap while avoiding insets.bottom double-count.
const TAB_SCENE_FAB_CLEARANCE = floatingCopilotGutter + spacing.xxl + spacing.md;

function ScrollJumpTopPill({
  scrollY,
  threshold,
  onPress,
}: {
  scrollY: SharedValue<number>;
  threshold: number;
  onPress: () => void;
}) {
  const visible = useDerivedValue(() => shouldShowScrollTop(scrollY.value, threshold), [threshold]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: withTiming(visible.value ? 1 : 0, { duration: ANIM_DURATION_MS }),
    transform: [{ scale: withTiming(visible.value ? 1 : 0.85, { duration: ANIM_DURATION_MS }) }],
  }));

  const animatedProps = useAnimatedProps(() => ({
    pointerEvents: visible.value ? ('auto' as const) : ('none' as const),
  }));

  return (
    <Animated.View animatedProps={animatedProps} style={animatedStyle}>
      <ScalePressable
        testID="companion-scroll-jump-top"
        accessibilityRole="button"
        accessibilityLabel="Scroll to top"
        haptic="selection"
        scaleTo={0.92}
        style={styles.pill}
        onPress={onPress}
      >
        <Ionicons name="arrow-up" size={18} color={colors.textPrimary} />
      </ScalePressable>
    </Animated.View>
  );
}

function ScrollJumpBottomPill({
  scrollY,
  contentHeight,
  viewportHeight,
  threshold,
  onPress,
}: {
  scrollY: SharedValue<number>;
  contentHeight: SharedValue<number>;
  viewportHeight: SharedValue<number>;
  threshold: number;
  onPress: () => void;
}) {
  const visible = useDerivedValue(
    () =>
      shouldShowScrollBottom(scrollY.value, contentHeight.value, viewportHeight.value, threshold),
    [threshold],
  );

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: withTiming(visible.value ? 1 : 0, { duration: ANIM_DURATION_MS }),
    transform: [{ scale: withTiming(visible.value ? 1 : 0.85, { duration: ANIM_DURATION_MS }) }],
  }));

  const animatedProps = useAnimatedProps(() => ({
    pointerEvents: visible.value ? ('auto' as const) : ('none' as const),
  }));

  return (
    <Animated.View animatedProps={animatedProps} style={animatedStyle}>
      <ScalePressable
        testID="companion-scroll-jump-bottom"
        accessibilityRole="button"
        accessibilityLabel="Scroll to bottom"
        haptic="selection"
        scaleTo={0.92}
        style={styles.pill}
        onPress={onPress}
      >
        <Ionicons name="arrow-down" size={18} color={colors.textPrimary} />
      </ScalePressable>
    </Animated.View>
  );
}

export function ScrollJumpControls({
  scrollY,
  contentHeight,
  viewportHeight,
  onScrollToTop,
  onScrollToBottom,
  topThreshold = SCROLL_JUMP_TOP_THRESHOLD,
  bottomThreshold = SCROLL_JUMP_BOTTOM_THRESHOLD,
  hasTabBar = false,
  bottomOffset,
}: ScrollJumpControlsProps) {
  const insets = useSafeAreaInsets();
  const bottomClearance =
    bottomOffset !== undefined
      ? bottomOffset + (hasTabBar ? 0 : insets.bottom)
      : hasTabBar
        ? TAB_SCENE_FAB_CLEARANCE
        : insets.bottom + spacing.lg;

  return (
    <View
      testID="companion-scroll-jump-controls"
      pointerEvents="box-none"
      style={[styles.container, { bottom: bottomClearance }]}
    >
      <ScrollJumpTopPill scrollY={scrollY} threshold={topThreshold} onPress={onScrollToTop} />
      {onScrollToBottom && contentHeight && viewportHeight ? (
        <ScrollJumpBottomPill
          scrollY={scrollY}
          contentHeight={contentHeight}
          viewportHeight={viewportHeight}
          threshold={bottomThreshold}
          onPress={onScrollToBottom}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: spacing.sm,
    position: 'absolute',
    right: spacing.lg,
    zIndex: 18,
  },
  pill: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface + 'EE',
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1,
    height: 40,
    justifyContent: 'center',
    width: 40,
    ...Platform.select({
      ios: {
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.32,
        shadowRadius: 8,
      },
      android: {
        elevation: 6,
      },
      default: {},
    }),
  },
});
