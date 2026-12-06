import React from 'react';

import { isStoreScreenshotMode } from '../../../lib/store-screenshot-mode';
import { colors } from '../../../lib/theme';
import type { SettingsStatusTone } from '../settings-summary-model';
import { SettingsActionRow, SettingsRowGroup } from '../SettingsRowGroup';

export interface WorkspaceSystemSectionProps {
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

export function WorkspaceSystemSection({
  profilesRowSummary,
  gatewayTone,
  voiceAsrRowSummary,
  voiceSummaryTone,
  diagnosticsRowSummary,
  updateDownloaded,
  onOpenGatewaySheet,
  onOpenVoiceSheet,
  onOpenSystemSheet,
}: WorkspaceSystemSectionProps) {
  return (
    <SettingsRowGroup title="Workspace & System">
      <SettingsActionRow
        testID="settings-row-gateway"
        icon="server-outline"
        iconColor={colors.accent}
        title="Gateway Profiles & Auth"
        subtitle="Profiles, QR pairing, credentials & URLs"
        value={profilesRowSummary}
        valueTone={gatewayTone}
        onPress={onOpenGatewaySheet}
      />

      {!isStoreScreenshotMode ? (
        <SettingsActionRow
          testID="settings-row-voice"
          icon="hardware-chip-outline"
          iconColor={colors.lifecycleReleasing}
          title="Voice Models & Setup"
          subtitle="Sherpa on-device ASR & microphone check"
          value={voiceAsrRowSummary}
          valueTone={voiceSummaryTone}
          onPress={onOpenVoiceSheet}
        />
      ) : null}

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
