import { useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  isNativeSessionBetweenTurns,
  Methods,
  nativeFileRestoreAction,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import type { NativeWorkspaceTarget } from '../../../lib/native-workspace-target';
import { useConnectionStore } from '../../../store/connection';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import { useNativeTargetCatalog } from '../use-native-target-catalog';

/** Puts a turn's files back, or undoes that, after asking. */
export function NativeFileRestore({
  event,
  workspace,
  sessionState,
  resumesOnInput,
}: {
  event: NativeSessionEvent;
  workspace: NativeWorkspaceTarget;
  sessionState: NativeSessionInfo['state'];
  resumesOnInput?: true;
}) {
  const client = useConnectionStore((state) => state.client);
  const connected = useConnectionStore((state) => state.status === 'connected');
  const catalog = useNativeTargetCatalog(true);
  const [asking, setAsking] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // A second tap can come before the button redraws as restoring.
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const action = nativeFileRestoreAction(
    event,
    { workerManaged: Boolean(workspace.worker), state: sessionState, resumesOnInput },
    catalog.data,
  );
  if (!action) return null;
  const waiting = !isNativeSessionBetweenTurns({ state: sessionState });
  const locked = !client || !connected || waiting || restoring;

  const restore = async () => {
    if (!client || locked || inFlight.current) return;
    inFlight.current = true;
    setRestoring(true);
    setError('');
    try {
      await client.request(
        Methods.NATIVE_SESSION_RESTORE_FILES,
        {
          sessionId: workspace.sessionId,
          executionNodeId: workspace.executionNodeId,
          sequence: action.sequence,
        },
        // Git writes the files until it is done; giving up early would hide the outcome.
        null,
      );
      setAsking(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      setRestoring(false);
    }
  };

  return (
    <View>
      {asking ? (
        <>
          <Text style={styles.text}>
            {waiting ? 'Wait for the current turn to finish.' : action.confirm}
          </Text>
          <View style={styles.row}>
            <Pressable
              testID="companion-native-file-restore-apply"
              accessibilityRole="button"
              accessibilityState={{ disabled: locked }}
              disabled={locked}
              style={styles.button}
              onPress={() => void restore()}
            >
              <Text style={styles.buttonText}>{restoring ? 'Restoring…' : action.label}</Text>
            </Pressable>
            <Pressable
              testID="companion-native-file-restore-cancel"
              accessibilityRole="button"
              disabled={restoring}
              style={styles.button}
              onPress={() => {
                setAsking(false);
                setError('');
              }}
            >
              <Text style={styles.buttonText}>Cancel</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <Pressable
          testID="companion-native-file-restore"
          accessibilityRole="button"
          accessibilityState={{ disabled: locked }}
          disabled={locked}
          style={styles.messageToggle}
          onPress={() => setAsking(true)}
        >
          <Text style={locked ? styles.muted : styles.buttonText}>{action.label}</Text>
        </Pressable>
      )}
      {error ? (
        <Text testID="companion-native-file-restore-error" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
