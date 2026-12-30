import { useRouter } from 'expo-router';
import React from 'react';

import { isStoreScreenshotMode } from '../../../lib/store-screenshot-mode';
import { colors } from '../../../lib/theme';
import type { SettingsStatusTone } from '../settings-summary-model';
import { SettingsActionRow, SettingsRowGroup } from '../SettingsRowGroup';

/** Live summaries and openers for the rows that open a settings sheet. */
export interface SettingsSheetRowsProps {
  profilesRowSummary: string;
  gatewayTone: SettingsStatusTone;
  voiceAsrRowSummary: string;
  voiceSummaryTone: SettingsStatusTone;
  diagnosticsRowSummary: string;
  updateDownloaded: boolean;
  onOpenGatewaySheet: () => void;
  onOpenVoiceSheet: () => void;
  onOpenSystemSheet: () => void;
}

export function GatewayProfilesRow({
  profilesRowSummary,
  gatewayTone,
  onOpenGatewaySheet,
}: SettingsSheetRowsProps) {
  return (
    <SettingsRowGroup title="Accounts" anchor="gateway-profiles">
      <SettingsActionRow
        testID="settings-row-gateway"
        icon="server-outline"
        iconColor={colors.accent}
        title="Gateway Profiles & Auth"
        subtitle="Profiles, QR pairing, credentials & URLs"
        value={profilesRowSummary}
        valueTone={gatewayTone}
        onPress={onOpenGatewaySheet}
        isLast
      />
    </SettingsRowGroup>
  );
}

export function VoiceModelsRow({
  voiceAsrRowSummary,
  voiceSummaryTone,
  onOpenVoiceSheet,
}: SettingsSheetRowsProps) {
  if (isStoreScreenshotMode) return null;
  return (
    <SettingsRowGroup title="Voice" anchor="voice-models">
      <SettingsActionRow
        testID="settings-row-voice"
        icon="hardware-chip-outline"
        iconColor={colors.lifecycleReleasing}
        title="Voice Models & Setup"
        subtitle="On-device transcription & microphone check"
        value={voiceAsrRowSummary}
        valueTone={voiceSummaryTone}
        onPress={onOpenVoiceSheet}
        isLast
      />
    </SettingsRowGroup>
  );
}

export function SystemRow({
  diagnosticsRowSummary,
  updateDownloaded,
  onOpenSystemSheet,
}: SettingsSheetRowsProps) {
  return (
    <SettingsRowGroup title="System" anchor="system">
      <SettingsActionRow
        testID="settings-row-system"
        icon="shield-checkmark-outline"
        iconColor={colors.statusOk}
        title="Updates, Diagnostics & About"
        subtitle="OTA updates, environment & app info"
        value={diagnosticsRowSummary}
        valueTone={updateDownloaded ? 'warn' : undefined}
        onPress={onOpenSystemSheet}
        isLast
      />
    </SettingsRowGroup>
  );
}

export function SetupGuideRow() {
  const router = useRouter();
  return (
    <SettingsRowGroup>
      <SettingsActionRow
        testID="settings-row-setup-guide"
        icon="sparkles-outline"
        iconColor={colors.accentHover}
        title="Show intro & setup guide"
        subtitle="How Farmslot works and how to connect"
        onPress={() => router.push('/setup-guide')}
        isLast
      />
    </SettingsRowGroup>
  );
}
