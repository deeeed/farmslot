import React, { memo, useCallback } from 'react';
import {
  type GestureResponderEvent,
  Pressable,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';

import { triggerImpactLight, triggerSelectionHaptic } from '../../lib/haptics';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

const PRESS_IN_SPRING = { damping: 24, stiffness: 420, mass: 0.7 } as const;
const PRESS_OUT_SPRING = { damping: 20, stiffness: 320, mass: 0.7 } as const;

export interface ScalePressableProps extends Omit<PressableProps, 'style'> {
  style?: StyleProp<ViewStyle>;
  scaleTo?: number;
  haptic?: 'selection' | 'light' | 'none';
}

export const ScalePressable = memo(function ScalePressable({
  style,
  scaleTo = 0.975,
  haptic = 'none',
  disabled,
  onPress,
  onPressIn,
  onPressOut,
  children,
  ...rest
}: ScalePressableProps) {
  const scale = useSharedValue(1);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      if (!disabled) {
        scale.value = withSpring(scaleTo, PRESS_IN_SPRING);
      }
      onPressIn?.(event);
    },
    [disabled, onPressIn, scale, scaleTo],
  );

  const handlePressOut = useCallback(
    (event: GestureResponderEvent) => {
      scale.value = withSpring(1, PRESS_OUT_SPRING);
      onPressOut?.(event);
    },
    [onPressOut, scale],
  );

  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      if (!disabled) {
        if (haptic === 'selection') triggerSelectionHaptic();
        else if (haptic === 'light') triggerImpactLight();
      }
      onPress?.(event);
    },
    [disabled, haptic, onPress],
  );

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPress={handlePress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={[style, animatedStyle]}
    >
      {children}
    </AnimatedPressable>
  );
});
