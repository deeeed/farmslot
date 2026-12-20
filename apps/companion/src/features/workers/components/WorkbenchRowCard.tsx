import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import {
  WORKBENCH_ARCHETYPE_LABELS,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';

import { colors, spacing } from '../../../lib/theme';
import { sessionRowView } from '../../../lib/workbench-sessions';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { SessionStatusBadge } from './SessionStatusBadge';

export const WorkbenchRowCard = React.memo(function WorkbenchRowCard({
  record,
  depth,
  watched,
  onOpen,
  onInspect,
  onToggleWatch,
}: {
  record: WorkbenchRecord;
  depth: number;
  watched: boolean;
  onOpen: (record: WorkbenchRecord) => void;
  /** Absent when the reader may not read a row's details. */
  onInspect?: (key: WorkbenchRowKey) => void;
  onToggleWatch: (record: WorkbenchRecord, event?: GestureResponderEvent) => void;
}) {
  const view = sessionRowView(record);
  const foreign = Boolean(record.foreignRedacted);
  const chat = record.ref.entity === 'native';
  const handleOpen = useCallback(() => onOpen(record), [onOpen, record]);
  const handleInspect = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onInspect?.(record.key);
    },
    [onInspect, record.key],
  );
  const handleToggleWatch = useCallback(
    (event: GestureResponderEvent) => onToggleWatch(record, event),
    [onToggleWatch, record],
  );

  return (
    <Pressable
      testID={
        record.ref.entity === 'native'
          ? `sessions-native-${record.ref.sessionId}`
          : `sessions-row-${record.key}`
      }
      disabled={foreign}
      style={[
        styles.workerCard,
        (view.tone === 'ok' || view.tone === 'running') && styles.workerCardActive,
        foreign && styles.workerCardShell,
        depth > 0 && { marginLeft: depth * spacing.md },
      ]}
      onPress={handleOpen}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          {record.title}
        </Text>
        {chat && !foreign ? (
          <Pressable
            testID="companion-session-watch-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: watched }}
            accessibilityLabel={
              watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'
            }
            style={[styles.watchButton, watched && styles.watchButtonActive]}
            onPress={handleToggleWatch}
            hitSlop={8}
          >
            <Text style={styles.watchButtonText}>{watched ? '★' : '☆'}</Text>
          </Pressable>
        ) : null}
        <View style={chat ? styles.nativeBadge : styles.pinnedBadge}>
          <Text style={chat ? styles.nativeBadgeText : styles.pinnedBadgeText}>
            {WORKBENCH_ARCHETYPE_LABELS[record.archetype]}
          </Text>
        </View>
        {view.state ? <SessionStatusBadge label={view.state} tone={view.tone} /> : null}
        {onInspect ? (
          <Pressable
            testID={`sessions-details-${record.key}`}
            accessibilityRole="button"
            accessibilityLabel={`Details of ${record.title}`}
            onPress={handleInspect}
            hitSlop={10}
          >
            <Ionicons name="information-circle-outline" size={18} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>
      {view.context ? (
        <Text style={styles.workerRef} numberOfLines={1}>
          {view.context}
        </Text>
      ) : null}
      {view.attention ? (
        <Text style={styles.attentionText} numberOfLines={1}>
          Needs you: {view.attention}
        </Text>
      ) : null}
      {view.chips.length ? (
        <View style={styles.chipRow}>
          {view.chips.map((chip) => (
            <Text key={chip} style={styles.chip} numberOfLines={1}>
              {chip}
            </Text>
          ))}
        </View>
      ) : null}
    </Pressable>
  );
});
