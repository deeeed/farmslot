import React from 'react';
import { Text, View } from 'react-native';

import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { isStoreScreenshotMode } from '../../../lib/store-screenshot-mode';
import { colors } from '../../../lib/theme';
import type { TmuxPrefixOption } from '../../../store/terminal-prefs';
import {
  VOICE_DICTATION_ENGINE_OPTIONS,
  type VoiceDictationEngine,
} from '../../native-conversation/gateway-voice-dictation';
import { settingsStyles as styles } from '../settings.styles';
import { SettingsInlineBlock, SettingsRowGroup } from '../SettingsRowGroup';

const TMUX_PREFIX_OPTIONS: readonly SegmentedControlOption<TmuxPrefixOption>[] = [
  { value: 'C-a', label: 'C-a' },
  { value: 'C-b', label: 'C-b' },
];

const VOICE_ENGINE_SEGMENTS: readonly SegmentedControlOption<VoiceDictationEngine>[] =
  VOICE_DICTATION_ENGINE_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    testID: `companion-voice-engine-${option.id}`,
  }));

export interface DailyPreferencesSectionProps {
  voiceDictationEngine: VoiceDictationEngine;
  voiceEngineError: string | null;
  gatewayVoiceSttReady: boolean;
  gatewayVoiceSttLabel: string;
  gatewayVoiceSttDetail: string;
  tmuxPrefix: TmuxPrefixOption;
  onSelectVoiceDictationEngine: (engine: VoiceDictationEngine) => void;
  onSelectTmuxPrefix: (prefix: TmuxPrefixOption) => void;
}

export function DailyPreferencesSection({
  voiceDictationEngine,
  voiceEngineError,
  gatewayVoiceSttReady,
  gatewayVoiceSttLabel,
  gatewayVoiceSttDetail,
  tmuxPrefix,
  onSelectVoiceDictationEngine,
  onSelectTmuxPrefix,
}: DailyPreferencesSectionProps) {
  return (
    <SettingsRowGroup title="Daily Preferences" anchor="daily-preferences">
      {!isStoreScreenshotMode ? (
        <SettingsInlineBlock
          icon="mic-outline"
          iconColor={colors.accent}
          anchor="voice-dictation"
          title="Voice Dictation"
          subtitle={gatewayVoiceSttDetail}
          trailing={
            <View
              style={[
                styles.miniBadge,
                {
                  borderColor: (gatewayVoiceSttReady ? colors.statusOk : colors.textMuted) + '66',
                },
              ]}
            >
              <Text
                style={[
                  styles.miniBadgeText,
                  {
                    color: gatewayVoiceSttReady ? colors.statusOk : colors.textSecondary,
                  },
                ]}
              >
                {gatewayVoiceSttLabel}
              </Text>
            </View>
          }
        >
          <SegmentedControl
            size="sm"
            options={VOICE_ENGINE_SEGMENTS}
            value={voiceDictationEngine}
            onChange={onSelectVoiceDictationEngine}
          />
          {voiceEngineError ? <Text style={styles.errorText}>{voiceEngineError}</Text> : null}
        </SettingsInlineBlock>
      ) : null}

      <SettingsInlineBlock
        icon="terminal-outline"
        iconColor={colors.lifecycleCustom}
        anchor="terminal-prefix"
        title="Terminal Prefix"
        subtitle="tmux prefix used by the terminal control bar"
        isLast
      >
        <SegmentedControl
          size="sm"
          options={TMUX_PREFIX_OPTIONS}
          value={tmuxPrefix}
          onChange={onSelectTmuxPrefix}
        />
      </SettingsInlineBlock>
    </SettingsRowGroup>
  );
}
