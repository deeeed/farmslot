import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import {
  type SessionGroupMode,
  WORKBENCH_ARCHETYPE_LABELS,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';

import { colors, spacing } from '../../../lib/theme';
import {
  paneCountLabel,
  type SessionRowView,
  sessionRowView,
} from '../../../lib/workbench-sessions';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { ObservableWorkStrip } from './ObservableWorkStrip';
import { SessionStatusBadge } from './SessionStatusBadge';
import { TreeParentCollapseBar } from './WorkersListHeaders';

function compactToneColor(tone: SessionRowView['tone']): string {
  if (tone === 'ok' || tone === 'running') return colors.statusOk;
  if (tone === 'warn' || tone === 'fail') return colors.statusWarn;
  return colors.textMuted;
}

function rowTestIdFor(record: WorkbenchRecord): string {
  return record.ref.entity === 'native'
    ? `sessions-native-${record.ref.sessionId}`
    : `sessions-row-${record.key}`;
}

interface RowRenderProps {
  record: WorkbenchRecord;
  view: SessionRowView;
  foreign: boolean;
  chat: boolean;
  watched: boolean;
  onInspect?: (event: GestureResponderEvent) => void;
  onToggleWatch: (event: GestureResponderEvent) => void;
}

const CompactWorkbenchRow = React.memo(function CompactWorkbenchRow({
  record,
  view,
  foreign,
  chat,
  watched,
  onPress,
  onInspect,
  onToggleWatch,
}: RowRenderProps & { onPress: () => void }) {
  const toneColor = compactToneColor(view.tone);
  const descendantAttention = foreign ? 0 : record.attention.descendantCount;
  const compactAttentionLabel = view.attention
    ? 'needs you'
    : descendantAttention > 0
      ? `${descendantAttention} need you`
      : '';
  const panes = paneCountLabel(record);
  return (
    <Pressable
      testID={rowTestIdFor(record)}
      disabled={foreign}
      style={[
        styles.compactCard,
        (view.tone === 'ok' || view.tone === 'running') && styles.workerCardActive,
        foreign && styles.workerCardShell,
      ]}
      onPress={onPress}
    >
      <View testID={`sessions-compact-${record.key}`} style={styles.compactRow}>
        <View style={[styles.compactStatusDot, { backgroundColor: toneColor }]} />
        <Text style={styles.compactTitle} numberOfLines={1}>
          {record.title}
        </Text>
        {compactAttentionLabel ? (
          <View
            testID={`sessions-compact-attention-${record.key}`}
            style={styles.compactAttentionBadge}
          >
            <Text style={styles.compactAttentionText} numberOfLines={1}>
              {compactAttentionLabel}
            </Text>
          </View>
        ) : view.state ? (
          <Text style={[styles.compactStateText, { color: toneColor }]} numberOfLines={1}>
            {view.state}
          </Text>
        ) : null}
        <Text style={styles.compactArchetypeText} numberOfLines={1}>
          {WORKBENCH_ARCHETYPE_LABELS[record.archetype]}
          {panes ? ` · ${panes}` : ''}
        </Text>
        {chat && !foreign ? (
          <Pressable
            testID="companion-session-watch-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: watched }}
            accessibilityLabel={
              watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'
            }
            style={[styles.compactWatchButton, watched && styles.watchButtonActive]}
            onPress={onToggleWatch}
            hitSlop={8}
          >
            <Text style={styles.compactWatchButtonText}>{watched ? '★' : '☆'}</Text>
          </Pressable>
        ) : null}
        {onInspect ? (
          <Pressable
            testID={`sessions-details-${record.key}`}
            accessibilityRole="button"
            accessibilityLabel={`Details of ${record.title}`}
            onPress={onInspect}
            hitSlop={10}
          >
            <Ionicons name="information-circle-outline" size={16} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>
      {view.work ? <ObservableWorkStrip work={view.work} /> : null}
    </Pressable>
  );
});

const StandardWorkbenchCardBody = React.memo(function StandardWorkbenchCardBody({
  record,
  view,
  foreign,
  chat,
  watched,
  onInspect,
  onToggleWatch,
}: RowRenderProps) {
  return (
    <>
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
            onPress={onToggleWatch}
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
            onPress={onInspect}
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
      {view.work ? <ObservableWorkStrip work={view.work} /> : null}
      {view.secondaryReposBadge || view.prStackBadge || view.chips.length ? (
        <View style={styles.chipRow}>
          {view.secondaryReposBadge ? (
            <View
              testID={`sessions-multi-repo-${record.key}`}
              accessible
              accessibilityLabel={view.secondaryReposBadge.accessibilityLabel}
              style={styles.multiRepoBadge}
            >
              <Text style={styles.multiRepoBadgeText} numberOfLines={1}>
                {view.secondaryReposBadge.label}
              </Text>
            </View>
          ) : null}
          {view.prStackBadge ? (
            <View
              testID={`sessions-pr-stack-${record.key}`}
              accessible
              accessibilityLabel={view.prStackBadge.accessibilityLabel}
              style={styles.prStackBadge}
            >
              <Text style={styles.prStackBadgeText} numberOfLines={1}>
                {view.prStackBadge.label}
              </Text>
            </View>
          ) : null}
          {view.chips.map((chip) => (
            <Text key={chip} style={styles.chip} numberOfLines={1}>
              {chip}
            </Text>
          ))}
        </View>
      ) : null}
    </>
  );
});

export const WorkbenchRowCard = React.memo(function WorkbenchRowCard({
  record,
  groupMode,
  depth,
  watched,
  childCount = 0,
  activeChildCount = 0,
  attentionChildCount = 0,
  collapsed = false,
  compact = false,
  onOpen,
  onInspect,
  onToggleWatch,
  onToggleCollapse,
}: {
  record: WorkbenchRecord;
  groupMode?: SessionGroupMode;
  depth: number;
  watched: boolean;
  childCount?: number;
  activeChildCount?: number;
  attentionChildCount?: number;
  collapsed?: boolean;
  compact?: boolean;
  onOpen: (record: WorkbenchRecord) => void;
  /** Absent when the reader may not read a row's details. */
  onInspect?: (key: WorkbenchRowKey) => void;
  onToggleWatch: (record: WorkbenchRecord, event?: GestureResponderEvent) => void;
  onToggleCollapse?: (key: WorkbenchRowKey) => void;
}) {
  const view = sessionRowView(record, groupMode);
  const foreign = Boolean(record.foreignRedacted);
  const chat = record.ref.entity === 'native';
  const rowTestID = rowTestIdFor(record);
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
  const handleToggleCollapse = useCallback(() => {
    onToggleCollapse?.(record.key);
  }, [onToggleCollapse, record.key]);

  const sharedProps: RowRenderProps = {
    record,
    view,
    foreign,
    chat,
    watched,
    onInspect: onInspect ? handleInspect : undefined,
    onToggleWatch: handleToggleWatch,
  };

  if (compact) {
    return <CompactWorkbenchRow {...sharedProps} onPress={handleOpen} />;
  }

  const cardStyle = [
    styles.workerCard,
    (view.tone === 'ok' || view.tone === 'running') && styles.workerCardActive,
    foreign && styles.workerCardShell,
    depth > 0 && { marginLeft: depth * spacing.md },
  ];

  if (childCount > 0 && onToggleCollapse) {
    return (
      <View style={cardStyle}>
        <Pressable testID={rowTestID} disabled={foreign} onPress={handleOpen}>
          <StandardWorkbenchCardBody {...sharedProps} />
        </Pressable>
        <TreeParentCollapseBar
          recordKey={record.key}
          childCount={childCount}
          activeChildCount={activeChildCount}
          attentionChildCount={attentionChildCount}
          collapsed={collapsed}
          onToggle={handleToggleCollapse}
        />
      </View>
    );
  }

  return (
    <Pressable testID={rowTestID} disabled={foreign} style={cardStyle} onPress={handleOpen}>
      <StandardWorkbenchCardBody {...sharedProps} />
    </Pressable>
  );
});
