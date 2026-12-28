import { Ionicons } from '@expo/vector-icons';
import React, { useEffect } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAppUpdates } from '../hooks/useAppUpdates';
import { useNativeUpdate } from '../hooks/useNativeUpdate';
import { triggerImpactLight, triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing } from '../lib/theme';

import { UPDATE_BANNER_FAB_CLEARANCE, UPDATE_BANNER_TAB_BAR_OFFSET } from './AppUpdateBanner';

/** Says a newer store release exists, and keeps that check fresh for Settings too. */
export function NativeUpdateBanner() {
  const insets = useSafeAreaInsets();
  const { bannerVisible: otaBannerVisible } = useAppUpdates();
  const { supported, availableVersion, dismissed, refresh, dismiss, openStore } = useNativeUpdate();

  useEffect(() => {
    if (!supported) return;
    void refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => subscription.remove();
  }, [refresh, supported]);

  // The OTA banner sits in the same place and needs only a restart, so it goes first.
  if (!availableVersion || dismissed || otaBannerVisible) return null;

  return (
    <View
      testID="companion-native-update-banner"
      accessibilityLiveRegion="polite"
      style={[styles.banner, { bottom: insets.bottom + UPDATE_BANNER_TAB_BAR_OFFSET }]}
    >
      <Pressable
        testID="companion-native-update-banner-open"
        accessibilityRole="link"
        accessibilityLabel={`Farmslot ${availableVersion} is available. Open the store`}
        style={({ pressed }) => [styles.open, pressed && styles.pressed]}
        onPress={() => {
          triggerImpactLight();
          openStore();
        }}
      >
        <Ionicons name="arrow-up-circle-outline" size={18} color={colors.accent} />
        <Text style={styles.text} numberOfLines={2}>
          Farmslot {availableVersion} is available
        </Text>
      </Pressable>
      <Pressable
        testID="companion-native-update-banner-dismiss"
        accessibilityRole="button"
        accessibilityLabel="Dismiss app update banner"
        hitSlop={8}
        style={({ pressed }) => [styles.dismiss, pressed && styles.pressed]}
        onPress={() => {
          triggerSelectionHaptic();
          dismiss();
        }}
      >
        <Ionicons name="close" size={16} color={colors.textSecondary} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    elevation: 12,
    flexDirection: 'row',
    left: spacing.md,
    paddingRight: spacing.sm,
    position: 'absolute',
    right: UPDATE_BANNER_FAB_CLEARANCE,
    zIndex: 260,
  },
  open: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    minWidth: 0,
    paddingHorizontal: spacing.md,
  },
  text: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  dismiss: {
    alignItems: 'center',
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  pressed: {
    opacity: 0.75,
  },
});
