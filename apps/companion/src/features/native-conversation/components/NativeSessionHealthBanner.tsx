import React, { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  buildNativeSessionHandoverBrief,
  dismissNativeSessionHealthBanner,
  type NativeSessionHealthDismissal,
} from '@farmslot/protocol/native-session-models';

import { colors, radii, tabularNums } from '../../../lib/theme';

import { resolveCompanionSessionHealthBannerModel } from './native-session-health-banner-model';

export interface NativeSessionHealthBannerProps {
  session: NativeSessionInfo | undefined;
  contextFill: NativeContextFillMetrics | null;
  /** Absent when the session cannot take input. */
  onCompact?: () => void;
  /** Opens the launcher for a fresh session in the same workspace. */
  onNewSessionHere?: () => void;
}

const TONE_BG = {
  warn: 'rgba(255, 204, 0, 0.12)',
  critical: 'rgba(255, 68, 68, 0.14)',
} as const;

/**
 * Compact single-line amber/red health strip for long sessions.
 * Dismissing either warn or critical collapses it into a tappable pill so risk stays visible
 * without consuming vertical chat space; tapping the pill re-expands the strip.
 */
export const NativeSessionHealthBanner = memo(function NativeSessionHealthBanner({
  session,
  contextFill,
  onCompact,
  onNewSessionHere,
}: NativeSessionHealthBannerProps) {
  const [dismissal, setDismissal] = useState<NativeSessionHealthDismissal>();
  const [copyFailedTurnKey, setCopyFailedTurnKey] = useState<string>();

  const currentTurnKey = session ? `${session.id}:${session.turnCount ?? 0}` : undefined;
  const model = resolveCompanionSessionHealthBannerModel({
    session,
    contextFill,
    dismissal,
    canCompact: Boolean(onCompact),
    canStartHere: Boolean(onNewSessionHere),
    copyFailed: Boolean(currentTurnKey && copyFailedTurnKey === currentTurnKey),
    now: Date.now(),
  });
  if (!model || !session) return null;

  const critical = model.tone === 'critical';
  const tint = critical ? colors.statusFail : colors.statusWarn;
  const backgroundColor = TONE_BG[model.tone];

  if (model.displayState === 'collapsed') {
    return (
      <View style={styles.pillRow}>
        <Pressable
          testID="companion-native-session-health-pill"
          accessibilityRole="button"
          accessibilityLabel={`${model.pillLabel}, ${model.detailLabel}. ${model.accessibilityDescription} Tap to expand.`}
          style={[styles.pill, { borderColor: tint, backgroundColor }]}
          onPress={() => setDismissal(undefined)}
        >
          <View style={[styles.dot, { backgroundColor: tint }]} />
          <Text style={[styles.pillText, { color: tint }]}>{model.pillLabel}</Text>
        </Pressable>
      </View>
    );
  }

  const handOver = () => {
    // The brief goes to the clipboard so it can open the fresh session's first message. Loaded on
    // press, so rendering the banner never loads the native clipboard module.
    const brief = buildNativeSessionHandoverBrief(session, model.evaluation);
    void import('expo-clipboard')
      .then((clipboard) => clipboard.setStringAsync(brief))
      .then(
        (copied) => {
          setCopyFailedTurnKey(copied ? undefined : model.turnKey);
          if (copied) onNewSessionHere?.();
        },
        // A failed copy keeps the user here, with the retry prompt on the button.
        () => setCopyFailedTurnKey(model.turnKey),
      );
  };

  return (
    <View
      testID="companion-native-session-health-banner"
      accessibilityRole={critical ? 'alert' : 'summary'}
      style={[styles.strip, { borderColor: tint, backgroundColor }]}
    >
      <View style={styles.summary}>
        <View style={[styles.dot, { backgroundColor: tint }]} />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          accessibilityLabel={model.accessibilityDescription}
          style={styles.summaryText}
        >
          <Text style={[styles.metricText, { color: tint }]}>{model.pillLabel}</Text>
          <Text style={styles.detailText}>{` · ${model.detailLabel}`}</Text>
        </Text>
      </View>
      <View style={styles.actions}>
        {model.showCompact ? (
          <Pressable
            testID="companion-native-session-health-compact"
            accessibilityRole="button"
            style={styles.action}
            onPress={onCompact}
          >
            <Text style={styles.actionText}>Compact</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="companion-native-session-health-handover"
          accessibilityRole="button"
          style={[styles.action, { borderColor: tint }]}
          onPress={handOver}
        >
          <Text style={[styles.actionText, styles.primaryActionText]}>{model.handoverLabel}</Text>
        </Pressable>
        <Pressable
          testID="companion-native-session-health-dismiss"
          accessibilityRole="button"
          accessibilityHint="Collapses this alert into a compact pill until the next turn"
          style={styles.action}
          onPress={() => setDismissal(dismissNativeSessionHealthBanner(model.tone, model.turnKey))}
        >
          <Text style={styles.actionText}>Dismiss</Text>
        </Pressable>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 12,
    marginVertical: 2,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
  },
  pillText: {
    fontSize: 11,
    fontWeight: '600',
    ...tabularNums,
  },
  strip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginHorizontal: 12,
    marginVertical: 3,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: 1,
    borderRadius: 8,
  },
  summary: {
    flexGrow: 1,
    flexShrink: 1,
    // Keep the health metric visible when large system text forces actions onto a second row.
    minWidth: 110,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: radii.pill,
    flexShrink: 0,
  },
  summaryText: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
    lineHeight: 15,
    color: colors.textPrimary,
  },
  metricText: {
    fontWeight: '600',
    ...tabularNums,
  },
  detailText: {
    color: colors.textSecondary,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  action: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  actionText: {
    color: colors.textPrimary,
    fontSize: 11,
    lineHeight: 14,
  },
  primaryActionText: {
    fontWeight: '600',
  },
});
