import React, { type ComponentRef, useCallback, useRef } from 'react';
import { View } from 'react-native';
import Animated, { useAnimatedRef } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { useShownMarker } from '../../hooks/useShownMarker';
import { baseStyles, spacing } from '../../lib/theme';

import { SettingsCategoryContent } from './components/SettingsCategoryContent';
import { SettingsHub } from './components/SettingsHub';
import { SettingsModals } from './components/SettingsModals';
import { settingsStyles as styles } from './settings.styles';
import { SETTINGS_CATEGORY_TITLES } from './settings-hub-model';
import {
  SettingsSpotlightContext,
  type SettingsSpotlightInput,
  useSettingsSpotlight,
} from './SettingsSpotlight';
import { useSettingsCategoryNav } from './use-settings-category-nav';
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
    sheetRowsProps,
    modalsProps,
  } = useSettingsController({ requestedSheet, onConsumeRequestedSheet });

  const { category, openCategory, query, setQuery, openResult } = useSettingsCategoryNav({
    requestedSection,
    requestedSetting,
    quickAsksSheetOpen,
    focus: spotlight.focus,
    scrollToTop: useCallback(
      () => scrollRef.current?.scrollTo({ y: 0, animated: false }),
      [scrollRef],
    ),
  });

  const title = category ? SETTINGS_CATEGORY_TITLES[category] : 'Settings';

  return (
    <View ref={viewportRef} collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title={title}
        scrollY={scrollY}
        showFilterError={false}
        showConnectionBanner={true}
        showGatewaySwitcher={false}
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
          <CollapsibleLargeTitle
            title={title}
            subtitle={category ? undefined : appDisplayName}
            scrollY={scrollY}
          />

          {category ? (
            <SettingsCategoryContent
              category={category}
              onBack={() => openCategory(null)}
              heroCardProps={heroCardProps}
              quickConnectProps={quickConnectProps}
              microphoneCardProps={microphoneCardProps}
              dailyPreferencesProps={dailyPreferencesProps}
              sheetRowsProps={sheetRowsProps}
              quickAsksSheetOpen={quickAsksSheetOpen}
              onOpenQuickAsksSheet={onOpenQuickAsksSheet}
              onCloseQuickAsksSheet={onCloseQuickAsksSheet}
            />
          ) : (
            <SettingsHub
              query={query}
              onChangeQuery={setQuery}
              onOpenCategory={openCategory}
              onOpenResult={openResult}
              heroCardProps={heroCardProps}
              quickConnectProps={quickConnectProps}
              sheetRowsProps={sheetRowsProps}
            />
          )}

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
