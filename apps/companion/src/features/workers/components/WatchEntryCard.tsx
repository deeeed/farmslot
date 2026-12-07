import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import type { TmuxWorkerRef, TmuxWorkerWatchEntry } from '@farmslot/protocol';

import { tmuxWorkerWatchEntrySubtitle, tmuxWorkerWatchEntryTitle } from '../../../lib/tmux-workers';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { SessionStatusBadge } from './SessionStatusBadge';

export const WatchEntryCard = React.memo(function WatchEntryCard({
  entry,
  onOpen,
  onRemove,
}: {
  entry: TmuxWorkerWatchEntry;
  onOpen: (ref: TmuxWorkerRef, title?: string) => void;
  onRemove: (entry: TmuxWorkerWatchEntry, event?: GestureResponderEvent) => void;
}) {
  const title = tmuxWorkerWatchEntryTitle(entry);
  const subtitle = tmuxWorkerWatchEntrySubtitle(entry);
  const handleOpen = useCallback(() => {
    onOpen(entry.ref, title);
  }, [entry.ref, onOpen, title]);
  const handleRemove = useCallback(
    (event: GestureResponderEvent) => {
      onRemove(entry, event);
    },
    [entry, onRemove],
  );

  return (
    <Pressable
      style={[styles.watchCard, !entry.live && styles.watchCardStale]}
      onPress={handleOpen}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          {title}
        </Text>
        <SessionStatusBadge
          label={entry.live ? 'live' : 'stale'}
          tone={entry.live ? 'ok' : 'muted'}
        />
        <Pressable
          style={[styles.watchButton, styles.watchButtonActive]}
          onPress={handleRemove}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>★</Text>
        </Pressable>
      </View>
      <Text style={styles.workerRef} numberOfLines={1}>
        {entry.ref.nodeId} · {entry.ref.session} · {entry.ref.target}
      </Text>
      <Text style={styles.workerStatus} numberOfLines={1}>
        {entry.worker?.status.label ?? entry.item.statusLabel ?? 'last seen terminal'}
      </Text>
      {subtitle ? (
        <Text style={styles.workerSubtitle} numberOfLines={2}>
          {subtitle}
        </Text>
      ) : null}
    </Pressable>
  );
});
