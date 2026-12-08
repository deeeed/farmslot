import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  type LayoutChangeEvent,
  Pressable,
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';

import { triggerSelectionHaptic } from '../../lib/haptics';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';

import {
  computeSegmentIndicatorGeometry,
  resolveSelectedSegmentIndex,
  SEGMENTED_TRACK_PADDING,
  type SegmentedControlOption,
} from './segmented-control-model';

const INDICATOR_SPRING = { damping: 22, stiffness: 280, mass: 0.8 } as const;

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedControlOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  style,
  testID,
}: SegmentedControlProps<T>) {
  const [trackWidth, setTrackWidth] = useState(0);
  const selectedIndex = resolveSelectedSegmentIndex(options, value);
  const geometry = computeSegmentIndicatorGeometry({
    trackWidth,
    count: options.length,
    selectedIndex,
    padding: SEGMENTED_TRACK_PADDING,
  });

  const translateX = useSharedValue(geometry.translateX);
  const width = useSharedValue(geometry.width);
  const hasMeasuredRef = useRef(false);

  useEffect(() => {
    if (!geometry.visible) return;
    width.value = geometry.width;
    if (!hasMeasuredRef.current) {
      hasMeasuredRef.current = true;
      translateX.value = geometry.translateX;
      return;
    }
    translateX.value = withSpring(geometry.translateX, INDICATOR_SPRING);
  }, [geometry.translateX, geometry.visible, geometry.width, translateX, width]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0) {
      setTrackWidth((prev) => (Math.abs(prev - nextWidth) < 0.5 ? prev : nextWidth));
    }
  }, []);

  const indicatorStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
    width: width.value,
  }));

  const compact = size === 'sm';

  return (
    <View
      testID={testID}
      accessibilityRole="tablist"
      onLayout={handleLayout}
      style={[styles.track, compact && styles.trackCompact, style]}
    >
      {geometry.visible ? (
        <Animated.View
          pointerEvents="none"
          style={[styles.indicator, compact && styles.indicatorCompact, indicatorStyle]}
        />
      ) : null}
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            testID={option.testID}
            accessibilityRole="tab"
            accessibilityLabel={option.accessibilityLabel ?? option.label}
            accessibilityState={{ selected }}
            style={[styles.option, compact && styles.optionCompact]}
            onPress={() => {
              if (option.value === value) return;
              triggerSelectionHaptic();
              onChange(option.value);
            }}
          >
            {option.icon ? (
              <Ionicons
                name={option.icon}
                size={compact ? 11 : 13}
                color={selected ? colors.bgBase : colors.textSecondary}
              />
            ) : null}
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
              style={[styles.label, compact && styles.labelCompact, selected && styles.labelActive]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    padding: SEGMENTED_TRACK_PADDING,
    position: 'relative',
  },
  trackCompact: {
    borderRadius: radii.pill,
  },
  indicator: {
    backgroundColor: colors.accent,
    borderRadius: radii.sm + 1,
    bottom: SEGMENTED_TRACK_PADDING,
    left: SEGMENTED_TRACK_PADDING,
    position: 'absolute',
    top: SEGMENTED_TRACK_PADDING,
  },
  indicatorCompact: {
    borderRadius: radii.pill,
  },
  option: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: 4,
    justifyContent: 'center',
    minWidth: 0,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  optionCompact: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs + 2,
  },
  label: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  labelCompact: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  labelActive: {
    color: colors.bgBase,
    fontWeight: '800',
  },
});
