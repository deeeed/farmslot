import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import type { TmuxWorkerSummary } from '@farmslot/protocol';

import { LivePulseDot } from '../../../components/ui/LivePulseDot';
import { colors } from '../../../lib/theme';
import {
  tmuxWorkerRefLabel,
  tmuxWorkerStateLabel,
  tmuxWorkerStateTone,
  tmuxWorkerSubtitle,
} from '../../../lib/tmux-workers';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';
import {
  formatSiblingExpandLabel,
  formatWorkerRowTitle,
  type TmuxWorkerItem,
} from '../workers-list-model';

import { SessionStatusBadge } from './SessionStatusBadge';

export const WorkerRowCard = React.memo(function WorkerRowCard({
  item,
  watched,
  onOpen,
  onToggleWatch,
  onToggleSession,
}: {
  item: TmuxWorkerItem;
  watched: boolean;
  onOpen: (worker: TmuxWorkerSummary) => void;
  onToggleWatch: (worker: TmuxWorkerSummary, event?: GestureResponderEvent) => void;
  onToggleSession: (sessionKey: string) => void;
}) {
  const { worker } = item;
  const stateTone = tmuxWorkerStateTone(worker);
  const isSiblingRole = item.role !== 'primary';
  const showExpandRow = !isSiblingRole && item.siblingCount > 0;
  const title = formatWorkerRowTitle(item);

  const handleOpen = useCallback(() => {
    onOpen(worker);
  }, [onOpen, worker]);
  const handleToggleWatch = useCallback(
    (event: GestureResponderEvent) => {
      onToggleWatch(worker, event);
    },
    [onToggleWatch, worker],
  );
  const handleToggleSession = useCallback(() => {
    onToggleSession(item.sessionKey);
  }, [item.sessionKey, onToggleSession]);

  return (
    <Pressable
      style={[
        styles.workerCard,
        isSiblingRole && styles.workerCardSibling,
        item.isShell && styles.workerCardShell,
        item.isActive && styles.workerCardActive,
      ]}
      onPress={handleOpen}
    >
      {item.isActive ? <View style={styles.activeAccentBar} /> : null}
      <View style={styles.workerTopRow}>
        {item.isActive ? <LivePulseDot color={colors.statusOk} active size={7} /> : null}
        <Text style={styles.workerTitle} numberOfLines={1}>
          {title}
        </Text>
        <Pressable
          style={[styles.watchButton, watched && styles.watchButtonActive]}
          onPress={handleToggleWatch}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>{watched ? '★' : '☆'}</Text>
        </Pressable>
        <SessionStatusBadge label={tmuxWorkerStateLabel(worker)} tone={stateTone} />
      </View>
      <Text style={styles.workerRef} numberOfLines={1}>
        {tmuxWorkerRefLabel(worker, item.sessionPaneCount)}
      </Text>
      <Text style={styles.workerStatus} numberOfLines={1}>
        {worker.status.label}
        {worker.status.stale ? ' · stale' : ''}
      </Text>
      <Text style={styles.workerSubtitle} numberOfLines={2}>
        {tmuxWorkerSubtitle(worker)}
      </Text>
      {item.isShell ? (
        <View style={styles.shellBadge}>
          <Text style={styles.shellBadgeText}>shell</Text>
        </View>
      ) : null}
      {showExpandRow ? (
        <Pressable style={styles.expandRow} onPress={handleToggleSession} hitSlop={8}>
          <Text style={styles.expandText}>
            {formatSiblingExpandLabel(item.expanded, item.siblingCount)}
          </Text>
          <Text style={styles.expandChevron}>{item.expanded ? '▾' : '▸'}</Text>
        </Pressable>
      ) : null}
    </Pressable>
  );
});
