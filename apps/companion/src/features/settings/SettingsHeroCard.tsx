import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { LivePulseDot } from '../../components/ui/LivePulseDot';
import { ScalePressable } from '../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';

import type { GatewayHeroSummary, SettingsStatusTone } from './settings-summary-model';

export interface SettingsHeroCardProps {
  heroStatus: GatewayHeroSummary;
  gatewayName: string;
  gatewayKindLabel?: string | null;
  gatewayUrl: string;
  accountSummary?: string | null;
  versionLabel: string;
  accentColor: string;
  hasWhatsNew: boolean;
  onOpenWhatsNew: () => void;
  highlightConnectionSetup: boolean;
  onPrimaryAction: () => void;
  primaryActionLabel: string;
  signedOut: boolean;
  signOutDisabled: boolean;
  onSignOut: () => void;
}

function toneColor(tone: SettingsStatusTone): string {
  if (tone === 'ok') return colors.statusOk;
  if (tone === 'warn') return colors.statusWarn;
  if (tone === 'fail') return colors.statusFail;
  return colors.textMuted;
}

export function SettingsHeroCard({
  heroStatus,
  gatewayName,
  gatewayKindLabel,
  gatewayUrl,
  accountSummary,
  versionLabel,
  accentColor,
  hasWhatsNew,
  onOpenWhatsNew,
  highlightConnectionSetup,
  onPrimaryAction,
  primaryActionLabel,
  signedOut,
  signOutDisabled,
  onSignOut,
}: SettingsHeroCardProps) {
  const statusColor = toneColor(heroStatus.tone);

  return (
    <View style={styles.card} testID="settings-hero-card">
      <View style={styles.topRow}>
        <View
          style={[
            styles.statusPill,
            {
              backgroundColor: statusColor + '16',
              borderColor: statusColor + '44',
            },
          ]}
        >
          <LivePulseDot color={statusColor} active={heroStatus.pulsing} size={7} />
          <Text style={[styles.statusLabel, { color: statusColor }]} numberOfLines={1}>
            {heroStatus.label}
          </Text>
        </View>

        <View style={styles.topMeta}>
          <View style={styles.versionPill}>
            <View style={[styles.versionDot, { backgroundColor: accentColor }]} />
            <Text style={styles.versionText} numberOfLines={1}>
              {versionLabel}
            </Text>
          </View>
          {hasWhatsNew ? (
            <ScalePressable
              testID="settings-hero-whats-new"
              accessibilityRole="button"
              accessibilityLabel="What's New"
              haptic="selection"
              scaleTo={0.96}
              style={styles.whatsNewPill}
              onPress={onOpenWhatsNew}
            >
              <Ionicons name="sparkles-outline" size={12} color={colors.accent} />
              <Text style={styles.whatsNewText}>What's New</Text>
            </ScalePressable>
          ) : null}
        </View>
      </View>

      <View style={styles.identityBlock}>
        <View style={styles.nameRow}>
          <Text style={styles.gatewayName} numberOfLines={1}>
            {gatewayName}
          </Text>
          {gatewayKindLabel ? (
            <View style={styles.kindBadge}>
              <Text style={styles.kindBadgeText}>{gatewayKindLabel}</Text>
            </View>
          ) : null}
        </View>

        {gatewayUrl ? (
          <Text style={styles.gatewayUrl} numberOfLines={1} ellipsizeMode="middle">
            {gatewayUrl}
          </Text>
        ) : null}

        <Text style={styles.subtitle} numberOfLines={2}>
          {accountSummary ? `${accountSummary} · ${heroStatus.subtitle}` : heroStatus.subtitle}
        </Text>
      </View>

      <View style={styles.actionRow}>
        <ScalePressable
          testID="settings-hero-gateway-cta"
          accessibilityRole="button"
          haptic="selection"
          scaleTo={0.975}
          style={[
            styles.actionButton,
            highlightConnectionSetup ? styles.actionButtonPrimary : styles.actionButtonSecondary,
          ]}
          onPress={onPrimaryAction}
        >
          <Ionicons
            name={highlightConnectionSetup ? 'log-in-outline' : 'swap-horizontal-outline'}
            size={15}
            color={highlightConnectionSetup ? colors.bgBase : colors.textPrimary}
          />
          <Text
            style={[
              styles.actionButtonText,
              highlightConnectionSetup
                ? styles.actionButtonTextPrimary
                : styles.actionButtonTextSecondary,
            ]}
            numberOfLines={1}
          >
            {primaryActionLabel}
          </Text>
        </ScalePressable>

        {!signedOut ? (
          <ScalePressable
            testID="account-sign-out"
            accessibilityRole="button"
            accessibilityLabel="Sign out"
            haptic="selection"
            scaleTo={0.975}
            style={[styles.signOutButton, signOutDisabled && styles.disabledButton]}
            onPress={onSignOut}
            disabled={signOutDisabled}
          >
            <Ionicons name="log-out-outline" size={15} color={colors.textSecondary} />
            <Text style={styles.signOutText}>Sign out</Text>
          </ScalePressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.lg,
    padding: spacing.xl,
  },
  topRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  statusPill: {
    alignItems: 'center',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  statusLabel: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },
  topMeta: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  versionPill: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  versionDot: {
    borderRadius: 3,
    height: 6,
    width: 6,
  },
  versionText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  whatsNewPill: {
    alignItems: 'center',
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '50',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  whatsNewText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  identityBlock: {
    gap: spacing.xs + 1,
  },
  nameRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  gatewayName: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeLg + 1,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  kindBadge: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 2,
  },
  kindBadgeText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  gatewayUrl: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs + 1,
  },
  subtitle: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    lineHeight: 17,
    marginTop: spacing.xs,
  },
  actionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  actionButton: {
    alignItems: 'center',
    borderRadius: radii.md,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 38,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  actionButtonPrimary: {
    backgroundColor: colors.accent,
  },
  actionButtonSecondary: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderWidth: 1,
  },
  actionButtonText: {
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  actionButtonTextPrimary: {
    color: colors.bgBase,
    fontWeight: '800',
  },
  actionButtonTextSecondary: {
    color: colors.textPrimary,
  },
  signOutButton: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    justifyContent: 'center',
    minHeight: 38,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm + 2,
  },
  signOutText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  disabledButton: {
    opacity: 0.45,
  },
});
