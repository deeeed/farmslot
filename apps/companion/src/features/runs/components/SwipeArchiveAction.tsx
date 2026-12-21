import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text } from 'react-native';
import Animated, {
  type DerivedValue,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
} from 'react-native-reanimated';

import { runCardStyles as styles } from '../styles/run-card.styles';

export interface SwipeArchiveActionProps {
  progress: DerivedValue<number>;
  archiving: boolean;
  ticketOrPr: string;
  onPress: () => void;
}

export const SwipeArchiveAction = React.memo(function SwipeArchiveAction({
  progress,
  archiving,
  ticketOrPr,
  onPress,
}: SwipeArchiveActionProps) {
  const animatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 0.35, 1], [0.25, 0.85, 1], Extrapolation.CLAMP),
    transform: [{ scale: interpolate(progress.value, [0, 1], [0.9, 1], Extrapolation.CLAMP) }],
  }));

  return (
    <Animated.View style={[styles.swipeArchiveWrap, animatedStyle]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Archive run ${ticketOrPr}`}
        accessibilityState={{ disabled: archiving }}
        disabled={archiving}
        style={[styles.swipeArchiveButton, archiving && styles.runCardArchiveButtonDisabled]}
        onPress={onPress}
      >
        <Ionicons name="trash-outline" size={18} color="#ffffff" />
        <Text style={styles.swipeArchiveText}>{archiving ? 'Archiving…' : 'Archive'}</Text>
      </Pressable>
    </Animated.View>
  );
});
