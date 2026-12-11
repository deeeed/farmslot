import React, { useEffect, useMemo, useState } from 'react';
import { Animated, Easing, type StyleProp, type ViewStyle } from 'react-native';

export interface LivePulseDotProps {
  color: string;
  active?: boolean;
  size?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const PULSE_DURATION_MS = 950;
const EASE_IN_OUT = Easing.inOut(Easing.ease);
// One cycle rises over the first half and falls over the second, each half eased in and out.
const PULSE_CYCLE_EASING = (t: number) =>
  t < 0.5 ? EASE_IN_OUT(t * 2) / 2 : 0.5 + EASE_IN_OUT(t * 2 - 1) / 2;
const STATIC_STYLE = { opacity: 1, transform: [{ scale: 1 }] };

/**
 * Tiny breathing indicator. Only loops while `active` is true; renders as a static dot otherwise.
 *
 * The loop runs on the native animated driver, which writes opacity and scale straight to the
 * view. A Reanimated loop commits the whole shadow tree on every frame instead: with a few dots
 * on mounted tabs that kept the UI thread committing continuously, and a large open conversation
 * then starved React's own commits until Fabric aborted (ShadowTree commit attempts >= 1024).
 */
export function LivePulseDot({ color, active = true, size = 7, style, testID }: LivePulseDotProps) {
  const [pulse] = useState(() => new Animated.Value(active ? 0 : 1));

  useEffect(() => {
    if (!active) {
      pulse.stopAnimation();
      pulse.setValue(1);
      return;
    }
    pulse.setValue(0);
    // A single native-driver timing loops on the native side (no JS callback between legs or
    // cycles), so the pulse keeps its cadence while the JS thread is busy.
    const loop = Animated.loop(
      Animated.timing(pulse, {
        toValue: 1,
        duration: PULSE_DURATION_MS * 2,
        easing: PULSE_CYCLE_EASING,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [active, pulse]);

  const animatedStyle = useMemo(
    () =>
      active
        ? {
            opacity: pulse.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.45, 1, 0.45] }),
            transform: [
              {
                scale: pulse.interpolate({
                  inputRange: [0, 0.5, 1],
                  outputRange: [0.88, 1.08, 0.88],
                }),
              },
            ],
          }
        : STATIC_STYLE,
    [active, pulse],
  );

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
