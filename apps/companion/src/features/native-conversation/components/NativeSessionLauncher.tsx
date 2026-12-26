import { memo, useCallback, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  DEFAULT_COPILOT_DISPLAY_NAME,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';

import { isCopilotNativeSession } from '../../../lib/sessions-screen';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { useNativeConversationController } from '../use-native-conversation-controller';

import type { NativeLaunchOptionsValue } from './NativeLaunchOptions';
import { NativeSessionSetup } from './NativeSessionSetup';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface NativeSessionLauncherProps {
  creationViewModel: Controller['viewModel']['creation'];
  creationActions: Controller['actions']['creation'];
  sessions: readonly NativeSessionInfo[];
  unavailable: readonly string[];
  ready: boolean;
  copilotNativeSession?: NativeSessionTargetParams;
  copilotIdentityPending: boolean;
  /** Operator persona label; routing still uses the stable Co-Pilot identity. */
  copilotLabel?: string;
  onOpenCopilot?: () => void;
  onSelect: (session: NativeSessionInfo) => void;
}

interface LauncherSessionCardProps {
  session: NativeSessionInfo;
  isCopilot: boolean;
  copilotIdentityPending: boolean;
  copilotLabel: string;
  onOpenCopilot?: () => void;
  onSelect: (session: NativeSessionInfo) => void;
}

function LauncherSessionCard({
  session,
  isCopilot,
  copilotIdentityPending,
  copilotLabel,
  onOpenCopilot,
  onSelect,
}: LauncherSessionCardProps) {
  return (
    <Pressable
      accessibilityRole="button"
      testID={`companion-native-session-${session.id}`}
      disabled={copilotIdentityPending}
      style={[
        styles.card,
        isCopilot && styles.copilotSessionCard,
        copilotIdentityPending && styles.disabled,
      ]}
      onPress={() => {
        if (copilotIdentityPending) return;
        if (isCopilot && onOpenCopilot) {
          onOpenCopilot();
          return;
        }
        onSelect(session);
      }}
    >
      <View style={styles.cardHeaderRow}>
        <Text style={[styles.heading, styles.sessionCardTitle]}>
          {session.name ? `${session.name} · ` : ''}
          {session.runner} · {session.observedModel ?? session.model ?? 'Default model'}
        </Text>
        {isCopilot ? (
          <View
            testID={`companion-native-session-copilot-badge-${session.id}`}
            style={styles.copilotPill}
          >
            <Text style={styles.copilotPillText}>{copilotLabel}</Text>
          </View>
        ) : null}
      </View>
      {isCopilot ? (
        <Text
          testID={`companion-native-session-copilot-hint-${session.id}`}
          style={styles.copilotHint}
        >
          Managed by {copilotLabel} tab · Tap to open in {copilotLabel}
        </Text>
      ) : null}
      <Text style={styles.text}>
        {session.state} · {session.executionNodeId}
      </Text>
      <Text selectable style={styles.muted}>
        {session.cwd}
      </Text>
      <Text style={styles.muted}>{session.id}</Text>
    </Pressable>
  );
}

/**
 * Memoized native conversation launcher shown when no session is selected:
 * session creation form, collapsible unavailable-node details, and session picker cards.
 */
export const NativeSessionLauncher = memo(function NativeSessionLauncher({
  creationViewModel,
  creationActions,
  sessions,
  unavailable,
  ready,
  copilotNativeSession,
  copilotIdentityPending,
  copilotLabel = DEFAULT_COPILOT_DISPLAY_NAME,
  onOpenCopilot,
  onSelect,
}: NativeSessionLauncherProps) {
  const [showUnavailable, setShowUnavailable] = useState(false);

  const handleCreate = useCallback(
    (prompt: string, options: NativeLaunchOptionsValue) => {
      void creationActions.create(prompt, options).then((session) => {
        if (session) onSelect(session);
      });
    },
    [creationActions, onSelect],
  );

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <NativeSessionSetup
        viewModel={creationViewModel}
        actions={creationActions}
        onCreate={handleCreate}
      />
      {unavailable.length ? (
        <View>
          <Pressable
            testID="companion-native-unavailable-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: showUnavailable }}
            style={styles.button}
            onPress={() => setShowUnavailable((value) => !value)}
          >
            <Text style={styles.buttonText}>
              {showUnavailable ? 'Hide' : 'Show'} unavailable nodes ({unavailable.length})
            </Text>
          </Pressable>
          {showUnavailable
            ? unavailable.map((value, index) => (
                <Text
                  testID={`companion-native-unavailable-detail-${index}`}
                  style={styles.muted}
                  key={value}
                >
                  {value}
                </Text>
              ))
            : null}
        </View>
      ) : null}
      {copilotIdentityPending && sessions.length > 0 ? (
        <Text testID="companion-native-copilot-checking" style={styles.muted}>
          Checking Co-Pilot session…
        </Text>
      ) : null}
      {sessions.map((session) => {
        const isCopilot = isCopilotNativeSession(
          session,
          copilotNativeSession ? { nativeSession: copilotNativeSession } : null,
        );
        return (
          <LauncherSessionCard
            key={`${session.executionNodeId}:${session.id}`}
            session={session}
            isCopilot={isCopilot}
            copilotIdentityPending={copilotIdentityPending}
            copilotLabel={copilotLabel}
            onOpenCopilot={onOpenCopilot}
            onSelect={onSelect}
          />
        );
      })}
      {ready && !sessions.length ? (
        <Text style={styles.muted}>
          No conversations found. Choose a workspace and runner to start one.
        </Text>
      ) : null}
    </ScrollView>
  );
});
