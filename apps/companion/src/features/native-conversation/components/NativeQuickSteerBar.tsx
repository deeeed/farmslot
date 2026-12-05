import { memo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import type { QuickSteerChip } from '../native-quick-steer-model';

export interface NativeQuickSteerBarProps {
  chips: readonly QuickSteerChip[];
  onSelect: (chip: QuickSteerChip) => void;
}

/**
 * Compact one-thumb contextual quick-steer strip rendered directly above the composer.
 * Automatically hidden when the model yields zero chips (e.g. while typing or recording).
 */
export const NativeQuickSteerBar = memo(function NativeQuickSteerBar({
  chips,
  onSelect,
}: NativeQuickSteerBarProps) {
  if (!chips.length) return null;

  return (
    <View testID="companion-native-quick-steer-bar" style={styles.wrap}>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
      >
        {chips.map((chip) => {
          const isWarn = chip.tone === 'warn';
          const isAccent = chip.tone === 'accent';
          const isStop = chip.action.kind === 'stop';
          return (
            <ScalePressable
              key={chip.id}
              testID={`companion-native-quick-steer-chip-${chip.id}`}
              accessibilityRole="button"
              accessibilityLabel={chip.accessibilityLabel}
              haptic={isStop ? 'light' : 'selection'}
              scaleTo={0.96}
              style={[
                styles.chip,
                isAccent && styles.chipAccent,
                isWarn && (isStop ? styles.chipStop : styles.chipWarn),
              ]}
              onPress={() => onSelect(chip)}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.chipText,
                  isAccent && styles.chipTextAccent,
                  isWarn && (isStop ? styles.chipTextStop : styles.chipTextWarn),
                ]}
              >
                {chip.label}
              </Text>
            </ScalePressable>
          );
        })}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    height: 34,
    justifyContent: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingVertical: 2,
  },
  chip: {
    height: 28,
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgCard,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipAccent: {
    borderColor: colors.accent + '66',
    backgroundColor: colors.accent + '1a',
  },
  chipWarn: {
    borderColor: colors.statusWarn + '77',
    backgroundColor: colors.statusWarn + '1a',
  },
  chipStop: {
    borderColor: colors.statusFail + '77',
    backgroundColor: colors.statusFail + '1a',
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '700',
    lineHeight: 14,
  },
  chipTextAccent: {
    color: colors.accent,
  },
  chipTextWarn: {
    color: colors.statusWarn,
  },
  chipTextStop: {
    color: colors.statusFail,
  },
});
