import { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import { type ExternalFileSettings, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { currentFarmConnection } from '../../../lib/connection-authority';
import { baseStyles, spacing } from '../../../lib/theme';
import { useConnectionStore } from '../../../store/connection';
import { settingsStyles as styles } from '../settings.styles';
import { SettingsRowGroup } from '../SettingsRowGroup';

const query = resourceQuery<ExternalFileSettings>(Methods.CONFIG_EXTERNAL_FILES_GET);

export function ExternalFileSettingsSection() {
  const access = useConnectionStore((s) => s.workspaceAccess);
  const epoch = useConnectionStore((s) => s.authorityEpoch);
  const settings = useResourceQuery(access === 'farm' ? query : undefined);
  if (!settings.data) {
    return settings.error && settings.error.code !== 'AUTH_FORBIDDEN' ? (
      <SettingsRowGroup title="External file folders">
        <Text style={baseStyles.textSecondary}>{settings.error.message}</Text>
      </SettingsRowGroup>
    ) : null;
  }
  const saved = settings.data.externalFileAllowlistRoots.join('\n');
  return (
    <ExternalFileFoldersEditor key={epoch} saved={saved} ready={settings.status === 'ready'} />
  );
}

function ExternalFileFoldersEditor({ saved, ready }: { saved: string; ready: boolean }) {
  const connected = useConnectionStore((s) => s.status === 'connected');
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const text = draft ?? saved;

  async function save() {
    const { client } = useConnectionStore.getState();
    if (!client) return;
    const stillCurrent = currentFarmConnection(client, useConnectionStore.getState);
    if (!stillCurrent()) return;
    setSaving(true);
    setError('');
    try {
      await client.request(Methods.CONFIG_EXTERNAL_FILES_SET, {
        externalFileAllowlistRoots: text
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      } satisfies ExternalFileSettings);
      if (stillCurrent()) setDraft(undefined);
    } catch (cause) {
      if (stillCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  const editable = ready && connected && !saving;
  return (
    <SettingsRowGroup
      title="External file folders"
      anchor="external-files"
      footer="Add one absolute or ~/ folder per line. Admins in Bypass can preview files in these folders on the session's node."
    >
      <View style={{ padding: spacing.lg, gap: spacing.sm }}>
        <TextInput
          accessibilityLabel="External file folders"
          testID="settings-external-file-folders"
          style={styles.inlineInput}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          editable={editable}
          value={text}
          onChangeText={setDraft}
        />
        {error ? (
          <Text accessibilityRole="alert" style={baseStyles.textSecondary}>
            {error}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          disabled={!editable || text === saved}
          onPress={() => void save()}
          style={styles.inlineSaveBtn}
        >
          <Text style={styles.inlineSaveText}>{saving ? 'Saving…' : 'Save folders'}</Text>
        </Pressable>
      </View>
    </SettingsRowGroup>
  );
}
