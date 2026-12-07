import { memo } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import type { NativeDisplayMode } from '../../../lib/native-display-mode';
import type { NativeSlashCommandSpec } from '../../../lib/native-slash-commands';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeSlashCommandBarProps {
  matches: readonly NativeSlashCommandSpec[];
  currentMode: NativeDisplayMode;
  onSelect: (spec: NativeSlashCommandSpec) => void;
}

/** Lightweight composer slash-command bar rendered while typing `/` at the start of the draft. */
export const NativeSlashCommandBar = memo(function NativeSlashCommandBar({
  matches,
  currentMode,
  onSelect,
}: NativeSlashCommandBarProps) {
  if (!matches.length) return null;
  return (
    <View testID="companion-native-slash-menu" style={styles.slashMenu}>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.slashMenuList}
      >
        {matches.map((spec) => {
          const active =
            spec.source !== 'skill' && spec.source !== 'runner' && spec.id === currentMode;
          return (
            <Pressable
              key={spec.id}
              testID={`companion-native-slash-item-${spec.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${spec.command}: ${spec.description}`}
              style={[styles.slashPill, active && styles.slashPillActive]}
              onPress={() => onSelect(spec)}
            >
              <Text style={styles.slashPillCommand}>{spec.command}</Text>
              <Text numberOfLines={1} style={styles.slashPillDesc}>
                {active ? 'Active' : spec.description}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
});
