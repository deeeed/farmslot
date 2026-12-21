import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useMemo, useRef } from 'react';
import { ActivityIndicator, type FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { type SharedValue } from 'react-native-reanimated';

import type { BacklogItem, BacklogStatus } from '@farmslot/protocol';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import {
  isBacklogReadyTouchProofEnabled,
  recordBacklogReadyTouch,
} from '../../farmslot/backlog-ready-touch-proof';
import { colors, floatingCopilotGutter, fonts, radii, spacing } from '../../lib/theme';

import type { useBacklogController } from './use-backlog-controller';

export default function BacklogScreen({
  screen,
}: {
  screen: ReturnType<typeof useBacklogController>;
}) {
  const { state, actions } = screen;
  const listRef = useRef<FlatList<BacklogItem>>(null);
  const { scrollY, contentHeight, viewportHeight, scrollHandler, onContentSizeChange, onLayout } =
    useCollapsibleHeaderScroll();

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const listContentStyle = useMemo(
    () => [styles.list, { paddingBottom: state.bottomPadding }],
    [state.bottomPadding],
  );
  const renderBacklogItem = useCallback(
    ({ item }: { item: BacklogItem }) => (
      <BacklogRow
        item={item}
        busy={state.busyItemId === item.id}
        ready={state.ready}
        onOpenItem={actions.openItem}
        onMarkReadyItem={actions.markReady}
        onEnqueueItem={actions.enqueue}
        onOpenRunItem={actions.openRun}
      />
    ),
    [
      actions.enqueue,
      actions.markReady,
      actions.openItem,
      actions.openRun,
      state.busyItemId,
      state.ready,
    ],
  );

  return (
    <View style={styles.container} testID="companion-screen-backlog">
      <CollapsibleHeaderBar
        title="Backlog"
        scrollY={scrollY}
        onPressTitle={scrollToTop}
        rightSlot={
          <>
            <HeaderFilterButton compact />
            <Pressable
              style={styles.createButton}
              disabled={!state.ready}
              onPress={actions.openCreate}
            >
              <Ionicons name="add" size={18} color={colors.bgBase} />
              <Text style={styles.createText}>New</Text>
            </Pressable>
          </>
        }
      />
      <ResourceReadStatus
        observation={state.observation}
        label="backlog"
        onRetry={() => void actions.refresh()}
        retryDisabled={!state.connected}
      />
      {state.error ? <Text style={styles.error}>{state.error}</Text> : null}
      <Animated.FlatList
        ref={listRef}
        data={state.visibleItems}
        keyExtractor={backlogItemKey}
        onScroll={scrollHandler}
        onContentSizeChange={onContentSizeChange}
        onLayout={onLayout}
        scrollEventThrottle={16}
        contentContainerStyle={listContentStyle}
        ListHeaderComponent={
          <BacklogListHeader
            count={state.visibleItems.length}
            scrollY={scrollY}
            onOpenWorkGraphs={actions.openWorkGraphs}
            onOpenQueue={actions.openQueue}
          />
        }
        ListEmptyComponent={
          state.loading ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Text style={styles.empty}>No active backlog items in this project scope.</Text>
          )
        }
        renderItem={renderBacklogItem}
      />
      <ScrollJumpControls
        scrollY={scrollY}
        contentHeight={contentHeight}
        viewportHeight={viewportHeight}
        onScrollToTop={scrollToTop}
        onScrollToBottom={scrollToBottom}
        hasTabBar
      />
    </View>
  );
}

function BacklogListHeader({
  count,
  scrollY,
  onOpenWorkGraphs,
  onOpenQueue,
}: {
  count: number;
  scrollY: SharedValue<number>;
  onOpenWorkGraphs: () => void;
  onOpenQueue: () => void;
}) {
  return (
    <View>
      <CollapsibleLargeTitle title="Backlog" subtitle={`${count} active items`} scrollY={scrollY} />
      <View style={styles.planningLinks}>
        <Pressable
          testID="companion-backlog-work-graphs"
          accessibilityRole="button"
          style={styles.secondaryButton}
          onPress={onOpenWorkGraphs}
        >
          <Text style={styles.secondaryText}>Plans</Text>
        </Pressable>
        <Pressable
          testID="companion-backlog-dispatch-queue"
          accessibilityRole="button"
          style={styles.secondaryButton}
          onPress={onOpenQueue}
        >
          <Text style={styles.secondaryText}>Dispatch queue</Text>
        </Pressable>
      </View>
    </View>
  );
}

function backlogItemKey(item: BacklogItem): string {
  return item.id;
}

const BacklogRow = React.memo(function BacklogRow({
  item,
  busy,
  ready,
  onMarkReadyItem,
  onEnqueueItem,
  onOpenRunItem,
  onOpenItem,
}: {
  item: BacklogItem;
  busy: boolean;
  ready: boolean;
  onMarkReadyItem: (item: BacklogItem) => void | Promise<void>;
  onEnqueueItem: (item: BacklogItem) => void;
  onOpenRunItem: (item: BacklogItem) => void;
  onOpenItem: (id: string) => void;
}) {
  const onOpen = useCallback(() => onOpenItem(item.id), [item.id, onOpenItem]);
  const onMarkReady = useCallback(() => void onMarkReadyItem(item), [item, onMarkReadyItem]);
  const onEnqueue = useCallback(() => onEnqueueItem(item), [item, onEnqueueItem]);
  const onOpenRun = item.runId ? () => onOpenRunItem(item) : undefined;
  const action = item.status === 'candidate' ? 'ready' : item.status === 'ready' ? 'enqueue' : null;
  const graphManaged = Boolean(item.workGraphId);
  const readyTestId = `companion-backlog-${item.id}-ready`;
  const readyDisabled = busy || !ready;

  return (
    <Pressable style={styles.card} onPress={onOpen}>
      <View style={styles.metaRow}>
        <Text style={[styles.status, { color: statusColor(item.status) }]}>{item.status}</Text>
        <Text style={styles.flow}>{item.flowType}</Text>
        <Text style={styles.project} numberOfLines={1}>
          {item.project}
        </Text>
      </View>
      <Text style={styles.ref} numberOfLines={1}>
        {item.sourceRef || item.id}
      </Text>
      <Text style={styles.itemTitle} numberOfLines={2}>
        {item.title}
      </Text>
      <View style={styles.actions}>
        {action === 'ready' ? (
          <Pressable
            testID={readyTestId}
            style={styles.secondaryButton}
            disabled={readyDisabled}
            onTouchStart={
              isBacklogReadyTouchProofEnabled()
                ? ({ nativeEvent }) =>
                    recordBacklogReadyTouch(nativeEvent, {
                      itemId: item.id,
                      testId: readyTestId,
                      disabled: readyDisabled,
                    })
                : undefined
            }
            onPress={(event) => {
              event.stopPropagation();
              onMarkReady();
            }}
          >
            <Text style={styles.secondaryText}>{busy ? 'Working…' : 'Mark ready'}</Text>
          </Pressable>
        ) : null}
        {action === 'enqueue' && !graphManaged ? (
          <Pressable
            testID={`companion-backlog-${item.id}-enqueue`}
            style={styles.primaryButton}
            disabled={busy || !ready}
            onPress={(event) => {
              event.stopPropagation();
              onEnqueue();
            }}
          >
            <Text style={styles.primaryText}>{busy ? 'Launching…' : 'Launch'}</Text>
          </Pressable>
        ) : null}
        {action === 'enqueue' && graphManaged ? (
          <Text style={styles.graphManaged}>Graph managed</Text>
        ) : null}
        {onOpenRun ? (
          <Pressable
            style={styles.secondaryButton}
            onPress={(event) => {
              event.stopPropagation();
              onOpenRun();
            }}
          >
            <Text style={styles.secondaryText}>Open run</Text>
          </Pressable>
        ) : null}
      </View>
    </Pressable>
  );
});

function statusColor(status: BacklogStatus): string {
  if (status === 'ready' || status === 'running') return colors.statusOk;
  if (status === 'failed' || status === 'needs-attention') return colors.statusFail;
  if (status === 'queued' || status === 'dispatching') return colors.statusWarn;
  return colors.textMuted;
}

const styles = StyleSheet.create({
  container: { backgroundColor: colors.bgBase, flex: 1 },
  planningLinks: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingBottom: spacing.md,
  },
  createButton: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    flexDirection: 'row',
    gap: spacing.xs,
    marginRight: floatingCopilotGutter,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  createText: { color: colors.bgBase, fontSize: fonts.sizeSm, fontWeight: '900' },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm, padding: spacing.lg },
  list: { gap: spacing.md, padding: spacing.lg },
  empty: { color: colors.textMuted, fontSize: fonts.sizeSm, paddingVertical: spacing.xl },
  card: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  metaRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  status: { fontFamily: fonts.mono, fontSize: fonts.sizeXs, fontWeight: '900' },
  flow: { color: colors.accent, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  project: { color: colors.textMuted, flex: 1, fontSize: fonts.sizeXs, textAlign: 'right' },
  ref: { color: colors.textSecondary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  itemTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
    lineHeight: 20,
  },
  actions: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, marginTop: spacing.xs },
  primaryButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  primaryText: { color: colors.bgBase, fontSize: fonts.sizeXs, fontWeight: '900' },
  secondaryButton: {
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  secondaryText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '900' },
  graphManaged: { color: colors.textMuted, fontSize: fonts.sizeXs },
});
