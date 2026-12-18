import React, { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  buildNativeSessionHandoverBrief,
  describeNativeSessionHealth,
  evaluateNativeSessionInfoHealth,
  isNativeSessionHealthBannerVisible,
  nativeSessionHealthTurnKey,
} from '@farmslot/protocol/native-session-models';

import { colors } from '../../../lib/theme';

export interface NativeSessionHealthBannerProps {
  session: NativeSessionInfo | undefined;
  contextFill: NativeContextFillMetrics | null;
  /** Absent when the session cannot take input. */
  onCompact?: () => void;
  /** Opens the launcher for a fresh session in the same workspace. */
  onNewSessionHere?: () => void;
}

/**
 * Amber/red growth warning for long sessions: context fill, journal size, spend and age.
 * A warning can be dismissed until the next turn; a critical one stays.
 */
export const NativeSessionHealthBanner = memo(function NativeSessionHealthBanner({
  session,
  contextFill,
  onCompact,
  onNewSessionHere,
}: NativeSessionHealthBannerProps) {
  const [dismissedTurnKey, setDismissedTurnKey] = useState<string>();
  const [copyFailed, setCopyFailed] = useState(false);
  if (!session || session.workerManaged) return null;
  const evaluation = evaluateNativeSessionInfoHealth(session, contextFill?.fillPercent, Date.now());
  const turnKey = nativeSessionHealthTurnKey(session);
  if (!isNativeSessionHealthBannerVisible(evaluation.tone, dismissedTurnKey, turnKey)) return null;
  const critical = evaluation.tone === 'critical';
  const tint = critical ? colors.statusFail : colors.statusWarn;
  const canCompact = Boolean(onCompact && session.capabilities.contextCompaction);
  const handOver = () => {
    // The brief goes to the clipboard so it can open the fresh session's first message. Loaded on
    // press, so rendering the banner never loads the native clipboard module.
    const brief = buildNativeSessionHandoverBrief(session, evaluation);
    void import('expo-clipboard')
      .then((clipboard) => clipboard.setStringAsync(brief))
      .then(
        (copied) => {
          setCopyFailed(!copied);
          if (copied) onNewSessionHere?.();
        },
        // A failed copy keeps the user here, with the reason shown on the button.
        () => setCopyFailed(true),
      );
  };
  return (
    <View
      testID="companion-native-session-health-banner"
      accessibilityRole={critical ? 'alert' : 'summary'}
      style={[styles.banner, { borderColor: tint }]}
    >
      <Text style={styles.text}>
        <Text style={[styles.title, { color: tint }]}>
          {critical ? 'Session too large: ' : 'Session growing large: '}
        </Text>
        {describeNativeSessionHealth(evaluation)}
      </Text>
      <View style={styles.actions}>
        {canCompact ? (
          <Pressable accessibilityRole="button" style={styles.action} onPress={onCompact}>
            <Text style={styles.actionText}>Compact now</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="companion-native-session-health-handover"
          accessibilityRole="button"
          style={styles.action}
          onPress={handOver}
        >
          <Text style={styles.actionText}>
            {copyFailed
              ? 'Copy failed, try again'
              : onNewSessionHere
                ? 'Hand over to fresh session'
                : 'Copy handover brief'}
          </Text>
        </Pressable>
        {critical ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityHint="Hides this warning until the next turn completes"
            style={styles.action}
            onPress={() => setDismissedTurnKey(turnKey)}
          >
            <Text style={styles.actionText}>Dismiss</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: 12,
    marginVertical: 4,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderRadius: 8,
    gap: 6,
  },
  text: { color: colors.textPrimary, fontSize: 12, lineHeight: 17 },
  title: { fontWeight: '600' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  action: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.textSecondary,
  },
  actionText: { color: colors.textPrimary, fontSize: 12 },
});
