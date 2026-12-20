import React, { useContext, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { type ResourceQueryState } from '@farmslot/protocol/client-cache';

import { useSharedClock } from '../hooks/useSharedClock';
import {
  type LabelledReadObservation,
  resourceReadMessages,
  savedForDisplay,
  visibleReadError,
} from '../lib/resource-read-status';
import { baseStyles, colors, spacing } from '../lib/theme';
import { useHeldConnection } from '../store/held-connection';

import { BottomSheet, BottomSheetHeader, BottomSheetScrollView } from './BottomSheet';
import { OfflineShown } from './offline-shown';

type ResourceReadStatusProps = {
  /** A persistent condition of the view itself, shown in the same fixed slot. */
  notice?: string | null;
  onRetry?: () => void;
  retryDisabled?: boolean;
  retryLabel?: string;
  /** Collapse to null when quiet instead of reserving the 44px fixed slot. */
  collapseWhenIdle?: boolean;
} & (
  | { observation: ResourceQueryState; label: string; observations?: never }
  | { observations: readonly LabelledReadObservation[]; observation?: never; label?: never }
);

/** One status slot. Fixed height by default so detail headers never shift; opt-in collapseWhenIdle. */
export function ResourceReadStatus({
  observation,
  label,
  observations,
  notice = null,
  onRetry,
  retryDisabled = false,
  retryLabel,
  collapseWhenIdle = false,
}: ResourceReadStatusProps) {
  const [details, setDetails] = useState(false);
  const connected = useHeldConnection();
  const offlineShown = useContext(OfflineShown);
  const reads = observations ?? (observation && label ? [{ observation, label }] : []);
  const stale = reads.some((read) => read.observation.status === 'stale' && read.observation.data);
  const now = useSharedClock(1_000, stale);
  const messages = [
    ...resourceReadMessages(reads, now, connected, !offlineShown),
    ...(notice ? [notice] : []),
  ];
  const text = messages.join(' · ');
  useEffect(() => {
    if (!text) setDetails(false);
  }, [text]);
  if (collapseWhenIdle && !text) return null;
  return (
    <View
      style={collapseWhenIdle ? styles.compactSlot : styles.slot}
      testID="resource-read-status-slot"
    >
      {text ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={text}
            onPress={() => setDetails(true)}
            style={collapseWhenIdle ? styles.compactMessage : styles.message}
          >
            <Text style={baseStyles.textSecondary} numberOfLines={1}>
              {text}
            </Text>
          </Pressable>
          {onRetry &&
          connected &&
          reads.some((read) =>
            visibleReadError(read.observation, savedForDisplay(read.observation, connected, now)),
          ) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={retryLabel ?? `Retry reading ${label ?? 'this view'}`}
              disabled={retryDisabled}
              onPress={onRetry}
              style={collapseWhenIdle ? styles.compactRetry : styles.retry}
            >
              <Text style={[baseStyles.textSecondary, { color: colors.accent }]}>Retry</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {details && text ? (
        <BottomSheet
          visible
          onClose={() => setDetails(false)}
          testID="resource-read-status-details"
          backdropAccessibilityLabel="Close read status"
          header={
            <BottomSheetHeader
              title="Read status"
              closeLabel="Close"
              closeTestID="resource-read-status-close"
              onClose={() => setDetails(false)}
            />
          }
        >
          <BottomSheetScrollView contentContainerStyle={styles.details}>
            {messages.map((message, index) => (
              <Text key={index} style={baseStyles.textSecondary}>
                {message}
              </Text>
            ))}
          </BottomSheetScrollView>
        </BottomSheet>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create({
  slot: {
    height: 44,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
  },
  compactSlot: {
    minHeight: 34,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    backgroundColor: colors.bgSurface,
    borderBottomWidth: 1,
    borderBottomColor: colors.bgCard,
  },
  message: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center' },
  compactMessage: { flex: 1, minWidth: 0, paddingVertical: spacing.xs, justifyContent: 'center' },
  retry: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md },
  compactRetry: { minHeight: 32, justifyContent: 'center', paddingHorizontal: spacing.md },
  details: { gap: spacing.md, paddingHorizontal: spacing.xl, paddingVertical: spacing.md },
});
