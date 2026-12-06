import { Ionicons } from '@expo/vector-icons';
import { memo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import type { QuickSteerChip } from '../native-quick-steer-model';

export interface NativeQuickSteerBarProps {
  chips: readonly QuickSteerChip[];
  onSelect: (chip: QuickSteerChip) => void;
  onConfigureQuickAsks?: () => void;
  showConfigureWhenEmpty?: boolean;
}

/**
 * Compact one-thumb contextual quick-steer & Quick-Ask strip rendered directly above the composer.
 * Automatically hidden when the model yields zero chips (e.g. while typing or recording).
 */
export const NativeQuickSteerBar = memo(function NativeQuickSteerBar({
  chips,
  onSelect,
  onConfigureQuickAsks,
  showConfigureWhenEmpty = false,
}: NativeQuickSteerBarProps) {
  if (!chips.length && !(showConfigureWhenEmpty && onConfigureQuickAsks)) return null;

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
          const isQuickAsk = Boolean(chip.quickAsk);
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
                isQuickAsk && styles.chipQuickAsk,
                isAccent && styles.chipAccent,
                isWarn && (isStop ? styles.chipStop : styles.chipWarn),
              ]}
              onPress={() => onSelect(chip)}
            >
              {isQuickAsk ? (
                <Ionicons name="sparkles-outline" size={12} color={colors.accent} />
              ) : null}
              <Text
                numberOfLines={1}
                style={[
                  styles.chipText,
                  isQuickAsk && styles.chipTextQuickAsk,
                  isAccent && styles.chipTextAccent,
                  isWarn && (isStop ? styles.chipTextStop : styles.chipTextWarn),
                ]}
              >
                {chip.label}
              </Text>
            </ScalePressable>
          );
        })}
        {onConfigureQuickAsks ? (
          <ScalePressable
            testID="companion-native-quick-asks-settings"
            accessibilityRole="button"
            accessibilityLabel="Configure Quick Asks"
            haptic="selection"
            scaleTo={0.95}
            style={[styles.chip, styles.chipConfig]}
            onPress={onConfigureQuickAsks}
          >
            <Ionicons name="settings-outline" size={13} color={colors.textSecondary} />
          </ScalePressable>
        ) : null}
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  chipQuickAsk: {
    borderColor: colors.accent + '55',
    backgroundColor: colors.accent + '16',
  },
  chipConfig: {
    paddingHorizontal: spacing.sm + 2,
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
  chipTextQuickAsk: {
    color: colors.textPrimary,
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
