import { Ionicons } from '@expo/vector-icons';
import React, { memo, useEffect } from 'react';
import { Pressable, Text } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';

import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

const ENTRANCE_SPRING = { damping: 22, stiffness: 300, mass: 0.8 } as const;

export interface NativeJumpLatestPillProps {
  label?: string;
  onPress: () => void;
}

/**
 * Floating "Jump to latest" pill overlaid at the bottom of the transcript when the user
 * scrolls away from the live tail. Plays its spring entrance once on appear so unseen count
 * updates do not flicker or replay the transition.
 */
export const NativeJumpLatestPill = memo(function NativeJumpLatestPill({
  label,
  onPress,
}: NativeJumpLatestPillProps) {
  const visible = Boolean(label);
  const progress = useSharedValue(0);

  useEffect(() => {
    if (!visible) {
      progress.value = 0;
      return;
    }
    progress.value = 0;
    progress.value = withSpring(1, ENTRANCE_SPRING);
  }, [progress, visible]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateY: (1 - progress.value) * 14 }],
  }));

  if (!label) return null;

  return (
    <Animated.View pointerEvents="box-none" style={[styles.jumpLatestWrap, animatedStyle]}>
      <Pressable
        testID="companion-native-jump-latest"
        accessibilityRole="button"
        accessibilityLabel={label}
        style={styles.jumpLatest}
        onPress={() => {
          triggerSelectionHaptic();
          onPress();
        }}
      >
        <Ionicons name="arrow-down" size={14} color={colors.accent} />
        <Text style={styles.jumpLatestText}>{label}</Text>
      </Pressable>
    </Animated.View>
  );
});
