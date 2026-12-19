import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { ScalePressable } from '../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';

import type { SettingAnchorId } from './settings-spotlight-model';
import type { SettingsStatusTone } from './settings-summary-model';
import { SettingsSpotlightAnchor } from './SettingsSpotlight';

export interface SettingsRowGroupProps {
  title?: string;
  footer?: string;
  /** Lets a settings deep link scroll to and highlight this group. */
  anchor?: SettingAnchorId;
  children: React.ReactNode;
}

export function SettingsRowGroup({ title, footer, anchor, children }: SettingsRowGroupProps) {
  return (
    <SettingsSpotlightAnchor anchor={anchor} style={styles.group}>
      {title ? <Text style={styles.groupTitle}>{title}</Text> : null}
      <View style={styles.card}>{children}</View>
      {footer ? <Text style={styles.groupFooter}>{footer}</Text> : null}
    </SettingsSpotlightAnchor>
  );
}

export interface SettingsActionRowProps {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  iconColor?: string;
  title: string;
  subtitle?: string;
  value?: string;
  valueTone?: SettingsStatusTone;
  onPress: () => void;
  testID?: string;
  disabled?: boolean;
  isLast?: boolean;
}

function resolveValueColor(tone?: SettingsStatusTone): string {
  if (tone === 'ok') return colors.statusOk;
  if (tone === 'warn') return colors.statusWarn;
  if (tone === 'fail') return colors.statusFail;
  return colors.textMuted;
}

export function SettingsActionRow({
  icon,
  iconColor = colors.accent,
  title,
  subtitle,
  value,
  valueTone,
  onPress,
  testID,
  disabled = false,
  isLast = false,
}: SettingsActionRowProps) {
  return (
    <ScalePressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={value ? `${title}, ${value}` : title}
      haptic="selection"
      scaleTo={0.985}
      disabled={disabled}
      onPress={onPress}
      style={[styles.row, !isLast && styles.rowBorder, disabled && styles.rowDisabled]}
    >
      <View style={[styles.iconBadge, { backgroundColor: iconColor + '1A' }]}>
        <Ionicons name={icon} size={16} color={iconColor} />
      </View>

      <View style={styles.copy}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={styles.rowSubtitle} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>

      <View style={styles.trailing}>
        {value ? (
          <Text
            style={[styles.rowValue, { color: resolveValueColor(valueTone) }]}
            numberOfLines={1}
          >
            {value}
          </Text>
        ) : null}
        <Ionicons name="chevron-forward" size={16} color={colors.textMuted} />
      </View>
    </ScalePressable>
  );
}

export interface SettingsInlineBlockProps {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  iconColor?: string;
  title: string;
  subtitle?: string;
  trailing?: React.ReactNode;
  anchor?: SettingAnchorId;
  children: React.ReactNode;
  isLast?: boolean;
}

export function SettingsInlineBlock({
  icon,
  iconColor = colors.accent,
  title,
  subtitle,
  trailing,
  anchor,
  children,
  isLast = false,
}: SettingsInlineBlockProps) {
  return (
    <SettingsSpotlightAnchor
      anchor={anchor}
      style={[styles.inlineBlock, !isLast && styles.rowBorder]}
    >
      <View style={styles.inlineHeader}>
        <View style={[styles.iconBadge, { backgroundColor: iconColor + '1A' }]}>
          <Ionicons name={icon} size={16} color={iconColor} />
        </View>
        <View style={styles.copy}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={styles.rowSubtitle} numberOfLines={2}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {trailing ? <View style={styles.inlineTrailing}>{trailing}</View> : null}
      </View>
      <View style={styles.inlineBody}>{children}</View>
    </SettingsSpotlightAnchor>
  );
}

const styles = StyleSheet.create({
  group: {
    gap: spacing.sm + 2,
  },
  groupTitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '700',
    letterSpacing: 0.7,
    paddingHorizontal: spacing.xs,
    textTransform: 'uppercase',
  },
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    overflow: 'hidden',
  },
  groupFooter: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 16,
    paddingHorizontal: spacing.xs,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 54,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md + 2,
  },
  rowBorder: {
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowDisabled: {
    opacity: 0.5,
  },
  iconBadge: {
    alignItems: 'center',
    borderRadius: radii.sm + 2,
    flexShrink: 0,
    height: 30,
    justifyContent: 'center',
    width: 30,
  },
  copy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  rowTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  rowSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 15,
  },
  trailing: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.xs + 2,
    maxWidth: '52%',
  },
  rowValue: {
    ...tabularNums,
    flexShrink: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
    textAlign: 'right',
  },
  inlineBlock: {
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md + 4,
  },
  inlineHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
  },
  inlineTrailing: {
    flexShrink: 0,
  },
  inlineBody: {
    gap: spacing.sm,
  },
});
