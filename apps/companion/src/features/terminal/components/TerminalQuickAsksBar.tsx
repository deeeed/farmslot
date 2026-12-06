import { Ionicons } from '@expo/vector-icons';
import React, { memo, useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { resolveQuickAsksForContext } from '@farmslot/protocol';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useQuickAsksStore } from '../../../store/quick-asks';

export interface TerminalQuickAsksBarProps {
  disabled: boolean;
  onSend: (prompt: string) => void;
  onConfigure?: () => void;
}

/**
 * Compact horizontal Quick-Ask strip rendered directly above the terminal command input bar.
 * One tap sends the configured terminal prompt into the active tmux worker pane.
 */
export const TerminalQuickAsksBar = memo(function TerminalQuickAsksBar({
  disabled,
  onSend,
  onConfigure,
}: TerminalQuickAsksBarProps) {
  const config = useQuickAsksStore((s) => s.config);
  const presets = useMemo(() => resolveQuickAsksForContext('terminal', config), [config]);

  if (presets.length === 0 && !onConfigure) return null;

  return (
    <View testID="companion-terminal-quick-asks-bar" style={styles.wrap}>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
      >
        {presets.map((preset) => (
          <ScalePressable
            key={preset.id}
            testID={`companion-terminal-quick-ask-${preset.id}`}
            accessibilityRole="button"
            accessibilityLabel={`Send terminal quick ask: ${preset.label}`}
            accessibilityState={{ disabled }}
            haptic="selection"
            scaleTo={0.96}
            disabled={disabled}
            onPress={() => onSend(preset.prompt)}
            style={[styles.chip, disabled && styles.chipDisabled]}
          >
            <Ionicons name="sparkles-outline" size={11} color={colors.accent} />
            <Text numberOfLines={1} style={styles.chipText}>
              {preset.label}
            </Text>
          </ScalePressable>
        ))}
        {onConfigure ? (
          <ScalePressable
            testID="companion-terminal-quick-asks-settings"
            accessibilityRole="button"
            accessibilityLabel="Configure Quick Asks"
            haptic="selection"
            scaleTo={0.95}
            onPress={onConfigure}
            style={[styles.chip, styles.configChip]}
          >
            <Ionicons name="settings-outline" size={12} color={colors.textSecondary} />
          </ScalePressable>
        ) : null}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 5,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
  },
  chip: {
    alignItems: 'center',
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '55',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 5,
    height: 26,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  chipDisabled: {
    opacity: 0.42,
  },
  configChip: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    paddingHorizontal: spacing.sm + 2,
  },
  chipText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '700',
    lineHeight: 14,
  },
});
