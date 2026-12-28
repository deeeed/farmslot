import React, { useState } from 'react';
import { Switch, Text } from 'react-native';

import { operatorPrefs, useOperatorPrefs } from '../../../lib/operator-prefs';
import { colors } from '../../../lib/theme';
import { settingsStyles as styles } from '../settings.styles';
import { SettingsInlineBlock, SettingsRowGroup } from '../SettingsRowGroup';

/** The gateway-wide choice to resume rate-limited chats on their own; off until turned on. */
export function QuotaResumeSettingsSection() {
  const { 'chat.quota.autoResume': enabled } = useOperatorPrefs();
  const [error, setError] = useState('');
  const save = (next: boolean) => {
    setError('');
    operatorPrefs
      .save({ 'chat.quota.autoResume': next })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  };
  return (
    <SettingsRowGroup title="Rate-limited chats">
      <SettingsInlineBlock
        icon="play-forward-outline"
        iconColor={colors.accent}
        anchor="chat.quota.autoResume"
        title="Resume after the limit resets"
        subtitle="The gateway sends one message to continue a chat that stopped on its account's usage limit. Off by default."
        isLast
        trailing={
          <Switch
            testID="companion-quota-auto-resume"
            accessibilityLabel="Resume rate-limited chats"
            value={enabled}
            onValueChange={save}
          />
        }
      >
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
      </SettingsInlineBlock>
    </SettingsRowGroup>
  );
}
