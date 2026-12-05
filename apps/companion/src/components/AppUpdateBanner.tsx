import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAppUpdates } from '../hooks/useAppUpdates';
import { triggerImpactLight, triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing } from '../lib/theme';
import { type AppUpdateStatus, formatUpdateBannerSubtitle } from '../store/app-updates-model';

/** Sits cleanly above the tab bar and clears the bottom-right draggable Co-Pilot FAB (`right: 12, width: 48`). */
export const UPDATE_BANNER_TAB_BAR_OFFSET = 64;
export const UPDATE_BANNER_FAB_CLEARANCE = 72;

export interface AppUpdateBannerCardProps {
  status: Extract<AppUpdateStatus, 'downloading' | 'downloaded' | 'restarting'>;
  subtitle: string | null;
  bottomOffset: number;
  onRestart: () => void;
  onDismiss: () => void;
}

export function AppUpdateBannerCard({
  status,
  subtitle,
  bottomOffset,
  onRestart,
  onDismiss,
}: AppUpdateBannerCardProps) {
  if (status === 'downloading' || status === 'restarting') {
    const label =
      status === 'downloading' ? 'Downloading Companion update…' : 'Restarting to apply update…';
    return (
      <View
        testID="companion-update-banner"
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={[styles.strip, { bottom: bottomOffset }]}
      >
        <ActivityIndicator size="small" color={colors.accent} />
        <Text style={styles.stripText} numberOfLines={1}>
          {label}
        </Text>
      </View>
    );
  }

  return (
    <View
      testID="companion-update-banner"
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[styles.readyBar, { bottom: bottomOffset }]}
    >
      <View style={styles.readyCopy}>
        <Ionicons name="arrow-up-circle" size={18} color={colors.bgBase} />
        <View style={styles.readyTextBlock}>
          <Text style={styles.readyTitle} numberOfLines={1}>
            Update ready
          </Text>
          {subtitle ? (
            <Text style={styles.readySubtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
      </View>

      <View style={styles.readyActions}>
        <Pressable
          testID="companion-update-banner-restart"
          accessibilityRole="button"
          accessibilityLabel="Restart to apply update"
          style={({ pressed }) => [styles.restartButton, pressed && styles.pressed]}
          onPress={() => {
            triggerImpactLight();
            onRestart();
          }}
        >
          <Text style={styles.restartText}>Restart</Text>
        </Pressable>

        <Pressable
          testID="companion-update-banner-dismiss"
          accessibilityRole="button"
          accessibilityLabel="Dismiss update banner"
          hitSlop={8}
          style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}
          onPress={() => {
            triggerSelectionHaptic();
            onDismiss();
          }}
        >
          <Ionicons name="close" size={16} color={colors.bgBase} />
        </Pressable>
      </View>
    </View>
  );
}

export function AppUpdateBanner() {
  const insets = useSafeAreaInsets();
  const {
    status,
    bannerVisible,
    downloadedUpdateId,
    downloadedUpdateMessage,
    reloadDownloadedUpdate,
    dismissBanner,
  } = useAppUpdates();

  if (
    !bannerVisible ||
    (status !== 'downloading' && status !== 'downloaded' && status !== 'restarting')
  ) {
    return null;
  }

  const bottomOffset = insets.bottom + UPDATE_BANNER_TAB_BAR_OFFSET;
  const subtitle = formatUpdateBannerSubtitle({
    downloadedUpdateId,
    downloadedUpdateMessage,
  });

  return (
    <AppUpdateBannerCard
      status={status}
      subtitle={subtitle}
      bottomOffset={bottomOffset}
      onRestart={() => {
        void reloadDownloadedUpdate();
      }}
      onDismiss={dismissBanner}
    />
  );
}

const styles = StyleSheet.create({
  strip: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: radii.pill,
    borderWidth: 1,
    elevation: 12,
    flexDirection: 'row',
    gap: spacing.sm,
    left: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    position: 'absolute',
    right: UPDATE_BANNER_FAB_CLEARANCE,
    zIndex: 260,
  },
  stripText: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  readyBar: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderColor: colors.accentHover,
    borderRadius: radii.md,
    borderWidth: 1,
    elevation: 12,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    left: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    position: 'absolute',
    right: UPDATE_BANNER_FAB_CLEARANCE,
    zIndex: 260,
  },
  readyCopy: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
  },
  readyTextBlock: {
    flex: 1,
    minWidth: 0,
  },
  readyTitle: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  readySubtitle: {
    color: colors.bgBase,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
    opacity: 0.84,
  },
  readyActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  restartButton: {
    backgroundColor: colors.bgBase,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  restartText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '800',
  },
  dismissButton: {
    alignItems: 'center',
    borderRadius: radii.sm,
    height: 26,
    justifyContent: 'center',
    width: 26,
  },
  pressed: {
    opacity: 0.75,
  },
});
