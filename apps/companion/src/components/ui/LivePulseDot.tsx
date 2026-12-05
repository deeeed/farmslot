import React, { useEffect } from 'react';
import { type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

export interface LivePulseDotProps {
  color: string;
  active?: boolean;
  size?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const PULSE_DURATION_MS = 950;

/**
 * Tiny UI-thread breathing indicator. Only runs a Reanimated loop while `active` is true;
 * renders as a static dot otherwise to save GPU/battery.
 */
export function LivePulseDot({ color, active = true, size = 7, style, testID }: LivePulseDotProps) {
  const pulse = useSharedValue(active ? 0 : 1);

  useEffect(() => {
    if (!active) {
      cancelAnimation(pulse);
      pulse.value = 1;
      return;
    }
    pulse.value = 0;
    pulse.value = withRepeat(
      withTiming(1, {
        duration: PULSE_DURATION_MS,
        easing: Easing.inOut(Easing.ease),
      }),
      -1,
      true,
    );
    return () => {
      cancelAnimation(pulse);
    };
  }, [active, pulse]);

  const animatedStyle = useAnimatedStyle(() => {
    if (!active) {
      return { opacity: 1, transform: [{ scale: 1 }] };
    }
    return {
      opacity: interpolate(pulse.value, [0, 1], [0.45, 1]),
      transform: [{ scale: interpolate(pulse.value, [0, 1], [0.88, 1.08]) }],
    };
  }, [active]);

  return (
    <Animated.View
      testID={testID}
      style={[
        {
          backgroundColor: color,
          borderRadius: size / 2,
          flexShrink: 0,
          height: size,
          width: size,
        },
        style,
        animatedStyle,
      ]}
    />
  );
}
