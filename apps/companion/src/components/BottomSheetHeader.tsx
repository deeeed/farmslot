import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radii, spacing } from '../lib/theme';

import { ScalePressable } from './ui/ScalePressable';
import { useSheetCloseHandler } from './bottom-sheet-dismiss-context';

export interface BottomSheetHeaderProps {
  title: string;
  /** Plain text, or a nested `<Text>` when part of the line needs its own color. */
  subtitle?: React.ReactNode;
  /** Badge or chip beside the title. */
  titleAccessory?: React.ReactNode;
  /** Buttons before the close control. */
  actions?: React.ReactNode;
  onClose: () => void;
  /** Text of the close pill; without it the control is a round close icon. */
  closeLabel?: string;
  closeTestID?: string;
  closeAccessibilityLabel?: string;
}

/** The one header every `<BottomSheet>` uses: title, optional subtitle, actions and close. */
export function BottomSheetHeader({
  title,
  subtitle,
  titleAccessory,
  actions,
  onClose,
  closeLabel,
  closeTestID,
  closeAccessibilityLabel,
}: BottomSheetHeaderProps) {
  const handleClose = useSheetCloseHandler(onClose);
  return (
    <View style={styles.header}>
      <View style={styles.copy}>
        <View style={styles.titleRow}>
          <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          {titleAccessory}
        </View>
        {subtitle ? (
          <Text numberOfLines={2} style={styles.subtitle}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {actions}
      <ScalePressable
        testID={closeTestID}
        accessibilityRole="button"
        accessibilityLabel={closeAccessibilityLabel ?? closeLabel ?? 'Close'}
        haptic="selection"
        scaleTo={0.96}
        hitSlop={8}
        style={closeLabel ? styles.closePill : styles.closeIcon}
        onPress={handleClose}
      >
        {closeLabel ? (
          <Text style={styles.closeText}>{closeLabel}</Text>
        ) : (
          <Ionicons name="close" size={17} color={colors.textPrimary} />
        )}
      </ScalePressable>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    alignItems: 'center',
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.md,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.sm,
  },
  copy: { flex: 1, gap: 2, minWidth: 0 },
  titleRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.md, minWidth: 0 },
  title: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeLg,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  subtitle: { color: colors.textMuted, fontSize: fonts.sizeXs + 1 },
  closePill: {
    backgroundColor: colors.accent + '1F',
    borderColor: colors.accent + '55',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 1,
  },
  closeText: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '800' },
  closeIcon: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: radii.pill,
    height: 30,
    justifyContent: 'center',
    width: 30,
  },
});
