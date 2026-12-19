import React from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '../../components/CollapsibleHeader';
import { useShownMarker } from '../../hooks/useShownMarker';
import { baseStyles, spacing } from '../../lib/theme';
import { SourceStatusSection } from '../sources/SourceStatusSection';

import { DailyPreferencesSection } from './components/DailyPreferencesSection';
import { ExternalFileSettingsSection } from './components/ExternalFileSettingsSection';
import { FeaturesSettingsSection } from './components/FeaturesSettingsSection';
import { MicrophoneSetupCard } from './components/MicrophoneSetupCard';
import { NotificationsSettingsSection } from './components/NotificationsSettingsSection';
import { QuickAsksSettingsSection } from './components/QuickAsksSettingsSection';
import { QuickConnectCard } from './components/QuickConnectCard';
import { SessionTransportSettingsSection } from './components/SessionTransportSettingsSection';
import { SettingsModals } from './components/SettingsModals';
import { SubscriptionQuotaSection } from './components/SubscriptionQuotaSection';
import { WorkspaceSystemSection } from './components/WorkspaceSystemSection';
import { settingsStyles as styles } from './settings.styles';
import { SettingsHeroCard } from './SettingsHeroCard';
import { useSettingsController, type UseSettingsControllerInput } from './use-settings-controller';

export type SettingsScreenProps = UseSettingsControllerInput;

export function SettingsScreen({ requestedSheet, onConsumeRequestedSheet }: SettingsScreenProps) {
  useShownMarker('companion-screen-settings');
  const insets = useSafeAreaInsets();
  const { scrollY, scrollHandler } = useCollapsibleHeaderScroll();

  const {
    appDisplayName,
    quickAsksSheetOpen,
    onOpenQuickAsksSheet,
    onCloseQuickAsksSheet,
    heroCardProps,
    quickConnectProps,
    microphoneCardProps,
    dailyPreferencesProps,
    workspaceSystemProps,
    modalsProps,
  } = useSettingsController({ requestedSheet, onConsumeRequestedSheet });

  return (
    <View style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Settings"
        scrollY={scrollY}
        showFilterError={false}
        showConnectionBanner={true}
      />

      <Animated.ScrollView
        testID="companion-screen-settings"
        keyboardShouldPersistTaps="handled"
        collapsable={false}
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        style={baseStyles.container}
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxxl + insets.bottom }]}
      >
        <CollapsibleLargeTitle title="Settings" subtitle={appDisplayName} scrollY={scrollY} />

        <SettingsHeroCard {...heroCardProps} />

        <QuickConnectCard {...quickConnectProps} />

        <MicrophoneSetupCard {...microphoneCardProps} />

        <SourceStatusSection
          context={{
            target: { scope: 'farm', targetId: 'farm' },
            actions: ['sync', 'pin', 'unpin'],
          }}
        />

        <NotificationsSettingsSection />

        <DailyPreferencesSection {...dailyPreferencesProps} />

        <SessionTransportSettingsSection />

        <SubscriptionQuotaSection />

        <ExternalFileSettingsSection />

        <FeaturesSettingsSection />

        <QuickAsksSettingsSection
          sheetOpen={quickAsksSheetOpen}
          onOpenSheet={onOpenQuickAsksSheet}
          onCloseSheet={onCloseQuickAsksSheet}
        />

        <WorkspaceSystemSection {...workspaceSystemProps} />

        <View
          testID="companion-screen-settings-end"
          accessible
          collapsable={false}
          accessibilityLabel="End of Settings"
          style={styles.captureEndMarker}
        />
      </Animated.ScrollView>

      <SettingsModals {...modalsProps} />
    </View>
  );
}
