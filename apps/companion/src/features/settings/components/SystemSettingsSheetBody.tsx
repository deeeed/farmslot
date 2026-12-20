import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { AppEnvironmentCard } from '../../../components/AppEnvironmentCard';
import { AppUpdateStatusCard } from '../../../components/AppUpdateStatusCard';
import { AppVersionBanner } from '../../../components/AppVersionBanner';
import { isStoreScreenshotMode } from '../../../lib/store-screenshot-mode';
import { baseStyles, colors, fonts, radii, spacing } from '../../../lib/theme';

const FARMSLOT_PROJECT_URL = 'https://farmslot.io';
const FARMSLOT_PRIVACY_URL = 'https://siteed.net/farmslot/privacy';

export interface SystemSettingsSheetBodyProps {
  onOpenExternalUrl: (url: string) => void;
  onOpenWhatsNew: () => void;
}

export function SystemSettingsSheetBody({
  onOpenExternalUrl,
  onOpenWhatsNew,
}: SystemSettingsSheetBodyProps) {
  return (
    <View style={styles.stack}>
      {!isStoreScreenshotMode ? (
        <>
          <AppUpdateStatusCard onOpenWhatsNew={onOpenWhatsNew} />
          <AppEnvironmentCard />
        </>
      ) : null}

      <View style={styles.aboutCard}>
        <AppVersionBanner />
        <Text style={styles.cardTitle}>About Farmslot</Text>
        <Text style={baseStyles.textSecondary}>
          Farmslot keeps the fleet observable from your phone and tablet.
        </Text>
        <Text style={styles.aboutCredit}>Built by Arthur Breton · Siteed</Text>
        <View style={styles.aboutLinks}>
          <Pressable
            style={styles.aboutLink}
            onPress={() => onOpenExternalUrl(FARMSLOT_PROJECT_URL)}
          >
            <Text style={styles.aboutLinkText}>farmslot.io</Text>
          </Pressable>
          <Pressable
            style={styles.aboutLink}
            onPress={() => onOpenExternalUrl(FARMSLOT_PRIVACY_URL)}
          >
            <Text style={styles.aboutLinkText}>Privacy Policy</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: {
    gap: spacing.md,
  },
  aboutCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd + 1,
    fontWeight: '700',
  },
  aboutCredit: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 16,
  },
  aboutLinks: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.lg,
    marginTop: spacing.xs,
  },
  aboutLink: {
    paddingVertical: spacing.xs,
  },
  aboutLinkText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
});
