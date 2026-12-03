import { memo } from 'react';
import { Pressable, Text, View } from 'react-native';

import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeQuietTurnCardProps {
  turnKey: string;
  label: string;
  streaming: boolean;
  open: boolean;
  onToggle: (turnKey: string) => void;
}

/**
 * Quiet-mode turn summary pill: shows a live phase indicator while the turn streams and a
 * compact expandable summary chip once settled. Tapping expands the turn's reasoning & work steps.
 */
export const NativeQuietTurnCard = memo(function NativeQuietTurnCard({
  turnKey,
  label,
  streaming,
  open,
  onToggle,
}: NativeQuietTurnCardProps) {
  return (
    <Pressable
      testID="companion-native-quiet-turn-pill"
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      style={[styles.quietTurnPill, streaming && styles.quietTurnPillStreaming]}
      onPress={() => onToggle(turnKey)}
    >
      <View style={styles.quietTurnRow}>
        {streaming ? (
          <View style={styles.thinkingPulse} />
        ) : (
          <Text style={styles.quietTurnChevron}>{open ? '▾' : '▸'}</Text>
        )}
        <Text
          numberOfLines={1}
          style={[styles.quietTurnLabel, streaming && styles.quietTurnLabelStreaming]}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );
});
