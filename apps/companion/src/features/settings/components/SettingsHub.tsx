import { Ionicons } from '@expo/vector-icons';
import React, { useMemo } from 'react';
import { StyleSheet, Text } from 'react-native';

import { isNotificationSnoozed, listFeatureFlagsForSurface } from '@farmslot/protocol';

import { InlineSearchInput } from '../../../components/InlineSearchInput';
import { colors, fonts, spacing } from '../../../lib/theme';
import { useAttentionPrefsStore } from '../../../store/attention-prefs';
import { useFeatureFlagsStore } from '../../../store/feature-flags';
import {
  formatNotificationsFeaturesSummary,
  searchSettings,
  SETTINGS_CATEGORY_IDS,
  SETTINGS_CATEGORY_TITLES,
  type SettingsCategoryId,
  type SettingsSearchResult,
} from '../settings-hub-model';
import type { SettingsStatusTone } from '../settings-summary-model';
import { SettingsHeroCard, type SettingsHeroCardProps } from '../SettingsHeroCard';
import { SettingsActionRow, SettingsRowGroup } from '../SettingsRowGroup';

import { QuickConnectCard, type QuickConnectCardProps } from './QuickConnectCard';
import type { SettingsSheetRowsProps } from './SettingsSheetRows';

type IconName = React.ComponentProps<typeof Ionicons>['name'];

const CATEGORY_ROWS: Readonly<
  Record<SettingsCategoryId, { icon: IconName; color: string; subtitle: string }>
> = {
  connection: {
    icon: 'git-network-outline',
    color: colors.accent,
    subtitle: 'Gateway status, quick connect, sources',
  },
  'chat-voice': {
    icon: 'chatbubbles-outline',
    color: colors.lifecycleReleasing,
    subtitle: 'Sessions, dictation, microphone, Quick Asks',
  },
  'notifications-features': {
    icon: 'notifications-outline',
    color: colors.statusWarn,
    subtitle: 'Alert delivery, snooze, feature toggles',
  },
  'quotas-accounts': {
    icon: 'speedometer-outline',
    color: colors.statusOk,
    subtitle: 'Gateway profiles, subscriptions, weekly quota',
  },
  'workspace-system': {
    icon: 'construct-outline',
    color: colors.lifecycleCustom,
    subtitle: 'File folders, updates, diagnostics',
  },
};

const COMPANION_FLAGS = listFeatureFlagsForSurface('companion');

export interface SettingsHubProps {
  query: string;
  onChangeQuery: (query: string) => void;
  onOpenCategory: (category: SettingsCategoryId) => void;
  onOpenResult: (result: SettingsSearchResult) => void;
  heroCardProps: SettingsHeroCardProps;
  quickConnectProps: QuickConnectCardProps;
  sheetRowsProps: SettingsSheetRowsProps;
}

function useCategorySummaries({
  heroCardProps,
  sheetRowsProps,
}: Pick<SettingsHubProps, 'heroCardProps' | 'sheetRowsProps'>) {
  const alertsEnabled = useAttentionPrefsStore((s) => s.enabled);
  const snoozedUntilMs = useAttentionPrefsStore((s) => s.snoozedUntilMs);
  const flags = useFeatureFlagsStore((s) => s.flags);
  const notificationsSummary = formatNotificationsFeaturesSummary({
    enabled: alertsEnabled,
    snoozed: isNotificationSnoozed({ snoozedUntilMs }, Date.now()),
    enabledFeatureCount: COMPANION_FLAGS.filter((def) => flags[def.id]).length,
  });
  const summaries: Record<SettingsCategoryId, { value: string; tone?: SettingsStatusTone }> = {
    connection: { value: heroCardProps.heroStatus.label, tone: heroCardProps.heroStatus.tone },
    'chat-voice': {
      value: sheetRowsProps.voiceAsrRowSummary,
      tone: sheetRowsProps.voiceSummaryTone,
    },
    'notifications-features': { value: notificationsSummary },
    'quotas-accounts': {
      value: sheetRowsProps.profilesRowSummary,
      tone: sheetRowsProps.gatewayTone,
    },
    'workspace-system': {
      value: sheetRowsProps.diagnosticsRowSummary,
      tone: sheetRowsProps.updateDownloaded ? 'warn' : undefined,
    },
  };
  return summaries;
}

function SettingsSearchResults({
  results,
  onOpenResult,
}: {
  results: readonly SettingsSearchResult[];
  onOpenResult: (result: SettingsSearchResult) => void;
}) {
  if (!results.length) {
    return (
      <Text testID="settings-search-empty" style={styles.empty}>
        No settings match.
      </Text>
    );
  }
  return (
    <SettingsRowGroup title={`${results.length} ${results.length === 1 ? 'match' : 'matches'}`}>
      {results.map((result, index) => (
        <SettingsActionRow
          key={result.id}
          testID={`settings-search-result-${result.id}`}
          icon={CATEGORY_ROWS[result.category].icon}
          iconColor={CATEGORY_ROWS[result.category].color}
          title={result.title}
          subtitle={SETTINGS_CATEGORY_TITLES[result.category]}
          onPress={() => onOpenResult(result)}
          isLast={index === results.length - 1}
        />
      ))}
    </SettingsRowGroup>
  );
}

/** Settings home: search, connection status, and one row per category with a live summary. */
export function SettingsHub({
  query,
  onChangeQuery,
  onOpenCategory,
  onOpenResult,
  heroCardProps,
  quickConnectProps,
  sheetRowsProps,
}: SettingsHubProps) {
  const results = useMemo(() => searchSettings(query), [query]);
  const summaries = useCategorySummaries({ heroCardProps, sheetRowsProps });
  const { heroStatus } = heroCardProps;

  return (
    <>
      <InlineSearchInput
        testID="settings-search-input"
        placeholder="Search settings"
        value={query}
        onChangeText={onChangeQuery}
      />
      {query.trim() ? (
        <SettingsSearchResults results={results} onOpenResult={onOpenResult} />
      ) : (
        <>
          {heroCardProps.highlightConnectionSetup ? (
            <>
              <SettingsHeroCard {...heroCardProps} />
              <QuickConnectCard {...quickConnectProps} />
            </>
          ) : (
            <SettingsRowGroup>
              <SettingsActionRow
                testID="settings-row-gateway"
                icon="radio-outline"
                iconColor={
                  heroStatus.tone === 'ok'
                    ? colors.statusOk
                    : heroStatus.tone === 'fail'
                      ? colors.statusFail
                      : colors.statusWarn
                }
                title={heroCardProps.gatewayName}
                subtitle={heroStatus.subtitle}
                value={heroStatus.label}
                valueTone={heroStatus.tone}
                onPress={heroCardProps.onPrimaryAction}
                isLast
              />
            </SettingsRowGroup>
          )}
          <SettingsRowGroup>
            {SETTINGS_CATEGORY_IDS.map((id, index) => (
              <SettingsActionRow
                key={id}
                testID={`settings-category-${id}`}
                icon={CATEGORY_ROWS[id].icon}
                iconColor={CATEGORY_ROWS[id].color}
                title={SETTINGS_CATEGORY_TITLES[id]}
                subtitle={CATEGORY_ROWS[id].subtitle}
                value={summaries[id].value}
                valueTone={summaries[id].tone}
                onPress={() => onOpenCategory(id)}
                isLast={index === SETTINGS_CATEGORY_IDS.length - 1}
              />
            ))}
          </SettingsRowGroup>
        </>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  empty: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    paddingHorizontal: spacing.xs,
  },
});
