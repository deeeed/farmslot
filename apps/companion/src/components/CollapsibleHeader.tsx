import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import React, { useCallback } from 'react';
import {
  type LayoutChangeEvent,
  Pressable,
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  type SharedValue,
  useAnimatedProps,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, spacing } from '../lib/theme';
import { useFilterStore } from '../store/filters';

import {
  clampValue,
  COMPACT_HEADER_HEIGHT,
  COMPACT_TITLE_REVEAL_END,
  COMPACT_TITLE_REVEAL_START,
  computeHeaderCollapseProgress,
  computeSubBarOffsetDelta,
  LARGE_TITLE_FADE_END,
  LARGE_TITLE_FADE_START,
} from './collapsible-header-model';
import { ConnectionBanner } from './ConnectionBanner';

/**
 * Creates a module-scoped Reanimated FlashList typed for item type `T` without type assertions.
 * Call once at module level per list screen so the animated component identity stays stable.
 */
export function createAnimatedFlashList<T>() {
  const TypedFlashList: React.ComponentType<
    FlashListProps<T> & { ref?: React.Ref<FlashListRef<T>> }
  > = FlashList;
  return Animated.createAnimatedComponent(TypedFlashList);
}

export interface CollapsibleHeaderScrollOptions {
  subBarHeight?: number;
}

export interface CollapsibleHeaderScrollState {
  scrollY: SharedValue<number>;
  subBarOffset: SharedValue<number>;
  contentHeight: SharedValue<number>;
  viewportHeight: SharedValue<number>;
  scrollHandler: ReturnType<typeof useAnimatedScrollHandler>;
  onContentSizeChange: (_width: number, height: number) => void;
  onLayout: (event: LayoutChangeEvent) => void;
  reset: () => void;
}

export function useCollapsibleHeaderScroll(
  options: CollapsibleHeaderScrollOptions = {},
): CollapsibleHeaderScrollState {
  const subBarHeight = options.subBarHeight ?? 0;
  const scrollY = useSharedValue(0);
  const subBarOffset = useSharedValue(0);
  const lastScrollY = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const viewportHeight = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler(
    {
      onScroll: (event) => {
        const y = event.contentOffset.y;
        scrollY.value = y;
        contentHeight.value = event.contentSize.height;
        viewportHeight.value = event.layoutMeasurement.height;
        subBarOffset.value = computeSubBarOffsetDelta({
          currentOffset: subBarOffset.value,
          prevScrollY: lastScrollY.value,
          nextScrollY: y,
          subBarHeight,
        });
        lastScrollY.value = y;
      },
    },
    [subBarHeight],
  );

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
    subBarOffset.value = 0;
    lastScrollY.value = 0;
  }, [lastScrollY, scrollY, subBarOffset]);

  return {
    scrollY,
    subBarOffset,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    reset,
  };
}

function FilterPersistenceErrorStrip() {
  const lastPersistenceError = useFilterStore((s) => s.lastPersistenceError);
  if (!lastPersistenceError) return null;
  return (
    <Text style={styles.filterErrorText} numberOfLines={2}>
      {lastPersistenceError}
    </Text>
  );
}

export interface CollapsibleHeaderBarProps {
  title: string;
  scrollY: SharedValue<number>;
  leftSlot?: React.ReactNode;
  rightSlot?: React.ReactNode;
  alwaysShowTitle?: boolean;
  collapseStart?: number;
  collapseEnd?: number;
  showConnectionBanner?: boolean;
  showFilterError?: boolean;
  onPressTitle?: () => void;
}

export function CollapsibleHeaderBar({
  title,
  scrollY,
  leftSlot,
  rightSlot,
  alwaysShowTitle = false,
  collapseStart = COMPACT_TITLE_REVEAL_START,
  collapseEnd = COMPACT_TITLE_REVEAL_END,
  showConnectionBanner = true,
  showFilterError = true,
  onPressTitle,
}: CollapsibleHeaderBarProps) {
  const insets = useSafeAreaInsets();

  const compactTitleStyle = useAnimatedStyle(() => {
    if (alwaysShowTitle) {
      return { opacity: 1, transform: [{ translateY: 0 }] };
    }
    const progress = computeHeaderCollapseProgress(scrollY.value, collapseStart, collapseEnd);
    return {
      opacity: progress,
      transform: [{ translateY: interpolate(progress, [0, 1], [6, 0], Extrapolation.CLAMP) }],
    };
  }, [alwaysShowTitle, collapseEnd, collapseStart]);

  const borderStyle = useAnimatedStyle(() => {
    const opacity = alwaysShowTitle
      ? 1
      : computeHeaderCollapseProgress(scrollY.value, collapseStart, collapseEnd);
    return { opacity };
  }, [alwaysShowTitle, collapseEnd, collapseStart]);

  const handlePressTitle = useCallback(() => {
    if (!onPressTitle) return;
    triggerSelectionHaptic();
    onPressTitle();
  }, [onPressTitle]);

  const titleText = (
    <Animated.Text
      numberOfLines={1}
      style={[
        styles.compactTitle,
        onPressTitle ? styles.compactTitleInPress : null,
        compactTitleStyle,
      ]}
    >
      {title}
    </Animated.Text>
  );

  return (
    <View style={[styles.headerOuter, { paddingTop: insets.top }]}>
      {showConnectionBanner ? <ConnectionBanner compact /> : null}
      <View style={styles.headerBar}>
        {leftSlot ? <View style={styles.sideSlot}>{leftSlot}</View> : null}
        {onPressTitle ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Scroll ${title} to top`}
            style={styles.compactTitlePress}
            onPress={handlePressTitle}
          >
            {titleText}
          </Pressable>
        ) : (
          titleText
        )}
        {rightSlot ? <View style={styles.rightSlot}>{rightSlot}</View> : null}
      </View>
      {showFilterError ? <FilterPersistenceErrorStrip /> : null}
      <Animated.View pointerEvents="none" style={[styles.headerHairline, borderStyle]} />
    </View>
  );
}

export interface CollapsibleLargeTitleProps {
  title: string;
  subtitle?: string;
  scrollY: SharedValue<number>;
  rightSlot?: React.ReactNode;
  fadeStart?: number;
  fadeEnd?: number;
  style?: StyleProp<ViewStyle>;
}

export function CollapsibleLargeTitle({
  title,
  subtitle,
  scrollY,
  rightSlot,
  fadeStart = LARGE_TITLE_FADE_START,
  fadeEnd = LARGE_TITLE_FADE_END,
  style,
}: CollapsibleLargeTitleProps) {
  const animatedStyle = useAnimatedStyle(() => {
    const progress = computeHeaderCollapseProgress(scrollY.value, fadeStart, fadeEnd);
    return {
      opacity: 1 - progress,
      transform: [{ translateY: interpolate(progress, [0, 1], [0, -6], Extrapolation.CLAMP) }],
    };
  }, [fadeEnd, fadeStart]);

  return (
    <Animated.View style={[styles.largeTitleRow, style, animatedStyle]}>
      <View style={styles.largeTitleBlock}>
        <Text style={styles.largeTitle} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={styles.largeSubtitle} numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {rightSlot ? <View style={styles.largeRightSlot}>{rightSlot}</View> : null}
    </Animated.View>
  );
}

export interface CollapsibleSubBarProps {
  subBarOffset: SharedValue<number>;
  maxHeight: number;
  children: React.ReactNode;
  overlay?: boolean;
  onMeasuredHeight?: (height: number) => void;
  style?: StyleProp<ViewStyle>;
}

export function CollapsibleSubBar({
  subBarOffset,
  maxHeight,
  children,
  overlay = true,
  onMeasuredHeight,
  style,
}: CollapsibleSubBarProps) {
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (!onMeasuredHeight) return;
      const measured = Math.ceil(event.nativeEvent.layout.height);
      if (measured > 0) onMeasuredHeight(measured);
    },
    [onMeasuredHeight],
  );

  const animatedStyle = useAnimatedStyle(() => {
    // Inline mode is used when no scrollable list is mounted (e.g. empty states), so it stays
    // fully visible and ignores scroll-driven subBarOffset to prevent controls being trapped hidden.
    if (!overlay || maxHeight <= 0) {
      return { opacity: 1, transform: [{ translateY: 0 }] };
    }
    const clamped = clampValue(subBarOffset.value, 0, maxHeight);
    const opacity = interpolate(clamped, [0, maxHeight], [1, 0], Extrapolation.CLAMP);
    return {
      opacity,
      transform: [{ translateY: -clamped }],
    };
  }, [maxHeight, overlay]);

  const animatedProps = useAnimatedProps(
    () => ({
      pointerEvents:
        overlay && maxHeight > 0 && subBarOffset.value >= maxHeight * 0.9
          ? ('none' as const)
          : ('auto' as const),
    }),
    [maxHeight, overlay],
  );

  // Always render Animated.View so switching between overlay and inline (e.g. when a search
  // filter temporarily yields 0 rows) never remounts children or drops TextInput focus.
  return (
    <Animated.View
      onLayout={handleLayout}
      animatedProps={animatedProps}
      style={[overlay ? styles.subBarOverlay : styles.subBarInline, style, animatedStyle]}
    >
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  headerOuter: {
    backgroundColor: colors.bgSurface,
    zIndex: 20,
  },
  headerBar: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    height: COMPACT_HEADER_HEIGHT,
    paddingHorizontal: spacing.lg,
  },
  sideSlot: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  compactTitlePress: {
    flex: 1,
    justifyContent: 'center',
    minHeight: 32,
    minWidth: 0,
  },
  compactTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    minWidth: 0,
  },
  compactTitleInPress: {
    flex: 0,
    flexShrink: 1,
  },
  rightSlot: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  filterErrorText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    paddingBottom: spacing.xs,
    paddingHorizontal: spacing.lg,
  },
  headerHairline: {
    backgroundColor: colors.borderSubtle,
    bottom: 0,
    height: StyleSheet.hairlineWidth,
    left: 0,
    position: 'absolute',
    right: 0,
  },
  largeTitleRow: {
    alignItems: 'flex-end',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    paddingBottom: spacing.md,
    paddingTop: spacing.xs,
  },
  largeTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  largeTitle: {
    color: colors.textPrimary,
    fontSize: 26,
    fontWeight: '800',
    letterSpacing: -0.5,
    lineHeight: 31,
  },
  largeSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    marginTop: 2,
    textTransform: 'uppercase',
  },
  largeRightSlot: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  subBarOverlay: {
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 10,
  },
  subBarInline: {
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
