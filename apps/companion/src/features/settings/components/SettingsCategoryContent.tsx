import React from 'react';

import { SourceStatusSection } from '../../sources/SourceStatusSection';
import type { SettingsCategoryId } from '../settings-hub-model';
import { SettingsHeroCard, type SettingsHeroCardProps } from '../SettingsHeroCard';
import { SettingsActionRow, SettingsRowGroup } from '../SettingsRowGroup';
import { SettingsSpotlightAnchor } from '../SettingsSpotlight';

import {
  DailyPreferencesSection,
  type DailyPreferencesSectionProps,
} from './DailyPreferencesSection';
import { ExternalFileSettingsSection } from './ExternalFileSettingsSection';
import { FeaturesSettingsSection } from './FeaturesSettingsSection';
import { MicrophoneSetupCard, type MicrophoneSetupCardProps } from './MicrophoneSetupCard';
import { NotificationsSettingsSection } from './NotificationsSettingsSection';
import { QuickAsksSettingsSection } from './QuickAsksSettingsSection';
import { QuickConnectCard, type QuickConnectCardProps } from './QuickConnectCard';
import { QuotaResumeSettingsSection } from './QuotaResumeSettingsSection';
import { SessionTransportSettingsSection } from './SessionTransportSettingsSection';
import {
  GatewayProfilesRow,
  type SettingsSheetRowsProps,
  SetupGuideRow,
  SystemRow,
  VoiceModelsRow,
} from './SettingsSheetRows';
import { SubscriptionQuotaSection } from './SubscriptionQuotaSection';

export interface SettingsCategoryContentProps {
  category: SettingsCategoryId;
  onBack: () => void;
  heroCardProps: SettingsHeroCardProps;
  quickConnectProps: QuickConnectCardProps;
  microphoneCardProps: MicrophoneSetupCardProps;
  dailyPreferencesProps: DailyPreferencesSectionProps;
  sheetRowsProps: SettingsSheetRowsProps;
  quickAsksSheetOpen: boolean;
  onOpenQuickAsksSheet: () => void;
  onCloseQuickAsksSheet: () => void;
}

/** The focused screen one settings hub row opens, with a way back to the hub. */
export function SettingsCategoryContent(props: SettingsCategoryContentProps) {
  return (
    <>
      <SettingsRowGroup>
        <SettingsActionRow
          testID="settings-category-back"
          icon="chevron-back"
          title="All settings"
          onPress={props.onBack}
          isLast
        />
      </SettingsRowGroup>
      <CategorySections {...props} />
    </>
  );
}

function CategorySections(props: SettingsCategoryContentProps) {
  switch (props.category) {
    case 'connection':
      return (
        <>
          <SettingsSpotlightAnchor anchor="connection">
            <SettingsHeroCard {...props.heroCardProps} />
          </SettingsSpotlightAnchor>
          <QuickConnectCard {...props.quickConnectProps} />
          <SetupGuideRow />
          <SettingsSpotlightAnchor anchor="sources">
            <SourceStatusSection
              context={{
                target: { scope: 'farm', targetId: 'farm' },
                actions: ['sync', 'pin', 'unpin'],
              }}
            />
          </SettingsSpotlightAnchor>
        </>
      );
    case 'chat-voice':
      return (
        <>
          <SessionTransportSettingsSection />
          <DailyPreferencesSection {...props.dailyPreferencesProps} />
          <QuotaResumeSettingsSection />
          <SettingsSpotlightAnchor anchor="microphone">
            <MicrophoneSetupCard {...props.microphoneCardProps} />
          </SettingsSpotlightAnchor>
          <VoiceModelsRow {...props.sheetRowsProps} />
          <QuickAsksSettingsSection
            sheetOpen={props.quickAsksSheetOpen}
            onOpenSheet={props.onOpenQuickAsksSheet}
            onCloseSheet={props.onCloseQuickAsksSheet}
          />
        </>
      );
    case 'notifications-features':
      return (
        <>
          <NotificationsSettingsSection />
          <FeaturesSettingsSection />
        </>
      );
    case 'quotas-accounts':
      return (
        <>
          <GatewayProfilesRow {...props.sheetRowsProps} />
          <SettingsSpotlightAnchor anchor="subscriptions">
            <SubscriptionQuotaSection />
          </SettingsSpotlightAnchor>
        </>
      );
    case 'workspace-system':
      return (
        <>
          <ExternalFileSettingsSection />
          <SystemRow {...props.sheetRowsProps} />
        </>
      );
  }
}
