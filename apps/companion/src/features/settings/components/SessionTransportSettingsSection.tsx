import { useState } from 'react';
import { Text } from 'react-native';

import { Methods, type SessionTransport, type SessionTransportSettings } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { currentFarmConnection } from '../../../lib/connection-authority';
import { colors } from '../../../lib/theme';
import { useConnectionStore } from '../../../store/connection';
import { settingsStyles as styles } from '../settings.styles';
import { SettingsInlineBlock, SettingsRowGroup } from '../SettingsRowGroup';

const query = resourceQuery<SessionTransportSettings>(Methods.CONFIG_SESSION_TRANSPORT_GET);

const TRANSPORT_SEGMENTS: readonly SegmentedControlOption<SessionTransport>[] = [
  { value: 'native', label: 'Farmslot Chat', testID: 'settings-session-transport-native' },
  { value: 'tmux', label: 'CLI Terminal', testID: 'settings-session-transport-tmux' },
];

/** The gateway default for new interactive sessions, shared with Command Center and the CLI. */
export function SessionTransportSettingsSection() {
  const access = useConnectionStore((s) => s.workspaceAccess);
  const connected = useConnectionStore((s) => s.status === 'connected');
  const settings = useResourceQuery(access === 'farm' ? query : undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!settings.data) {
    return settings.error && settings.error.code !== 'AUTH_FORBIDDEN' ? (
      <SettingsRowGroup title="Sessions">
        <Text style={styles.errorText}>{settings.error.message}</Text>
      </SettingsRowGroup>
    ) : null;
  }
  const value = settings.data.defaultTransport;
  const editable = connected && !saving && settings.status === 'ready';

  async function save(defaultTransport: SessionTransport) {
    const { client } = useConnectionStore.getState();
    if (!client || !editable || defaultTransport === value) return;
    const stillCurrent = currentFarmConnection(client, useConnectionStore.getState);
    setSaving(true);
    setError('');
    try {
      await client.request(Methods.CONFIG_SESSION_TRANSPORT_SET, { defaultTransport });
    } catch (cause) {
      if (stillCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsRowGroup title="Sessions" anchor="dispatch">
      <SettingsInlineBlock
        anchor="dispatch.sessionTransport"
        icon="chatbubbles-outline"
        iconColor={colors.accent}
        title="Default Session Interface"
        subtitle={`Runs from Dispatch and Run Flow, and roadmap and backlog refinement. ${
          settings.data.configured ? 'Saved on the gateway.' : 'Default: Farmslot Chat.'
        }`}
        isLast
      >
        <SegmentedControl
          size="sm"
          options={TRANSPORT_SEGMENTS}
          value={value}
          onChange={(next) => void save(next)}
        />
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
      </SettingsInlineBlock>
    </SettingsRowGroup>
  );
}
