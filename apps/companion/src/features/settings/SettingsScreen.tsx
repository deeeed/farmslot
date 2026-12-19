import React, { type ComponentRef, useCallback, useRef } from 'react';
import { View } from 'react-native';
import Animated, { useAnimatedRef } from 'react-native-reanimated';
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
import {
  SettingsSpotlightContext,
  type SettingsSpotlightInput,
  useSettingsSpotlight,
} from './SettingsSpotlight';
import { useSettingsController, type UseSettingsControllerInput } from './use-settings-controller';

export type SettingsScreenProps = UseSettingsControllerInput &
  Pick<SettingsSpotlightInput, 'requestedSection' | 'requestedSetting'>;

export function SettingsScreen({
  requestedSheet,
  onConsumeRequestedSheet,
  requestedSection,
  requestedSetting,
}: SettingsScreenProps) {
  useShownMarker('companion-screen-settings');
  const insets = useSafeAreaInsets();
  const { scrollY, scrollHandler } = useCollapsibleHeaderScroll();
  const viewportRef = useRef<ComponentRef<typeof View>>(null);
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const spotlight = useSettingsSpotlight({
    requestedSection,
    requestedSetting,
    viewportRef,
    scrollTo: useCallback(
      (y: number) => scrollRef.current?.scrollTo({ y, animated: true }),
      [scrollRef],
    ),
    getScrollY: useCallback(() => scrollY.value, [scrollY]),
  });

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
    <View ref={viewportRef} collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Settings"
        scrollY={scrollY}
        showFilterError={false}
        showConnectionBanner={true}
      />

      <Animated.ScrollView
        ref={scrollRef}
        testID="companion-screen-settings"
        keyboardShouldPersistTaps="handled"
        collapsable={false}
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        style={baseStyles.container}
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxxl + insets.bottom }]}
      >
        <SettingsSpotlightContext.Provider value={spotlight}>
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
        </SettingsSpotlightContext.Provider>
      </Animated.ScrollView>

      <SettingsModals {...modalsProps} />
    </View>
  );
}
