import type { ListRenderItemInfo } from '@shopify/flash-list';
import React, { useCallback, useMemo } from 'react';
import { type LayoutChangeEvent, Pressable, Text, View } from 'react-native';
import type { SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { isTmuxWorkerWatched } from '@farmslot/protocol';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
} from '../../components/CollapsibleHeader';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { useShownMarker } from '../../hooks/useShownMarker';
import type { SessionListItem } from '../../lib/workbench-sessions';
import { isNativeInWatchlist } from '../../store/watchlist-model';

import { CopilotPinnedCard } from './components/CopilotPinnedCard';
import { OrchestratorWatchCard } from './components/OrchestratorWatchCard';
import { WatchEntryCard } from './components/WatchEntryCard';
import { WorkbenchInspectorCard } from './components/WorkbenchInspectorCard';
import { WorkbenchRowCard } from './components/WorkbenchRowCard';
import { WorkerRowCard } from './components/WorkerRowCard';
import { WorkersFilterSheet } from './components/WorkersFilterSheet';
import {
  IdleShellsToggleRow,
  NodeHeaderRow,
  SessionGroupHeader,
  SessionsMoreRow,
  SessionsSectionHeader,
  WatchlistSectionHeader,
  WindowHeaderRow,
} from './components/WorkersListHeaders';
import { WorkersSubBar } from './components/WorkersSubBar';
import { workersScreenStyles as styles } from './styles/workers-screen.styles';
import { useWorkersScreenController } from './use-workers-screen-controller';
import {
  DEFAULT_HIDE_IDLE_SHELLS,
  sessionItemKeyExtractor,
  sessionItemType,
} from './workers-list-model';

const AnimatedSessionsList = createAnimatedFlashList<SessionListItem>();

const WORKERS_LIST_FOOTER = (
  <View
    testID="companion-screen-terminals-end"
    accessible
    collapsable={false}
    accessibilityLabel="End of Sessions"
    style={styles.captureEndMarker}
  />
);

type WorkersController = ReturnType<typeof useWorkersScreenController>;

const WorkersListHeader = React.memo(function WorkersListHeader({
  measuredSubBarHeight,
  scrollY,
  onTitleLayout,
}: {
  measuredSubBarHeight: number;
  scrollY: SharedValue<number>;
  onTitleLayout: (event: LayoutChangeEvent) => void;
}) {
  return (
    <View>
      <CollapsibleLargeTitle title="Sessions" scrollY={scrollY} onLayout={onTitleLayout} />
      <View style={{ height: measuredSubBarHeight }} />
    </View>
  );
});

type RowProps = Pick<
  WorkersController,
  | 'inspectRow'
  | 'inspector'
  | 'loadMore'
  | 'loadingMore'
  | 'moreError'
  | 'openCopilot'
  | 'openNativeSessions'
  | 'openRecord'
  | 'openWatchlistHref'
  | 'openWorker'
  | 'openWorkerRef'
  | 'orchestratorWatchlistItems'
  | 'remaining'
  | 'removeWatchedEntry'
  | 'removeWatchedOrchestratorItem'
  | 'showClosed'
  | 'toggleGroup'
  | 'toggleHideIdleShells'
  | 'toggleParent'
  | 'toggleSession'
  | 'toggleShowClosed'
  | 'toggleWatchedChat'
  | 'toggleWatchedWorker'
  | 'watchItems'
>;

function renderRow(item: SessionListItem, list: RowProps) {
  switch (item.type) {
    case 'copilot-pinned':
      return <CopilotPinnedCard card={item.card} onPress={list.openCopilot} />;
    case 'inspector':
      return <WorkbenchInspectorCard inspector={list.inspector} onOpen={list.openRecord} />;
    case 'sessions-header':
      return (
        <SessionsSectionHeader
          hint={item.hint}
          waitingCount={item.waitingCount}
          showClosed={list.showClosed}
          onToggleShowClosed={list.toggleShowClosed}
          onNewChat={list.openNativeSessions}
        />
      );
    case 'session-group':
      return (
        <SessionGroupHeader
          groupKey={item.key}
          label={item.label}
          count={item.count}
          activeCount={item.activeCount}
          attentionCount={item.attentionCount}
          collapsed={item.collapsed}
          onToggle={list.toggleGroup}
        />
      );
    case 'session': {
      const { ref } = item.record;
      return (
        <WorkbenchRowCard
          record={item.record}
          groupMode={item.groupMode}
          depth={item.depth}
          childCount={item.childCount}
          activeChildCount={item.activeChildCount}
          attentionChildCount={item.attentionChildCount}
          collapsed={item.collapsed}
          compact={item.compact}
          watched={
            ref.entity === 'native' &&
            isNativeInWatchlist(list.orchestratorWatchlistItems, ref.executionNodeId, ref.sessionId)
          }
          onOpen={list.openRecord}
          onInspect={list.inspectRow}
          onToggleWatch={list.toggleWatchedChat}
          onToggleCollapse={item.childCount > 0 ? list.toggleParent : undefined}
        />
      );
    }
    case 'sessions-more':
      return (
        <SessionsMoreRow
          remaining={list.remaining}
          loading={list.loadingMore}
          error={list.moreError}
          onLoadMore={list.loadMore}
        />
      );
    case 'idle-shells-toggle':
      return (
        <IdleShellsToggleRow
          hiddenCount={item.hiddenCount}
          hiding={item.hiding}
          onToggle={list.toggleHideIdleShells}
        />
      );
    case 'watch-header':
      return <WatchlistSectionHeader count={item.count} />;
    case 'orchestrator-watch':
      return (
        <OrchestratorWatchCard
          entry={item.entry}
          onOpenHref={list.openWatchlistHref}
          onRemove={list.removeWatchedOrchestratorItem}
        />
      );
    case 'watch-entry':
      return (
        <WatchEntryCard
          entry={item.entry}
          onOpen={list.openWorkerRef}
          onRemove={list.removeWatchedEntry}
        />
      );
    case 'header':
      return <NodeHeaderRow node={item.node} />;
    case 'window':
      return (
        <WindowHeaderRow
          window={item.window}
          windowName={item.windowName}
          paneCount={item.paneCount}
        />
      );
    case 'worker':
      return (
        <WorkerRowCard
          item={item}
          watched={isTmuxWorkerWatched(list.watchItems, item.worker.ref)}
          onOpen={list.openWorker}
          onToggleWatch={list.toggleWatchedWorker}
          onToggleSession={list.toggleSession}
        />
      );
  }
}

function useWorkersRowRenderer(controller: WorkersController) {
  const {
    inspectRow,
    inspector,
    loadMore,
    loadingMore,
    moreError,
    openCopilot,
    openNativeSessions,
    openRecord,
    openWatchlistHref,
    openWorker,
    openWorkerRef,
    orchestratorWatchlistItems,
    remaining,
    removeWatchedEntry,
    removeWatchedOrchestratorItem,
    showClosed,
    toggleGroup,
    toggleHideIdleShells,
    toggleParent,
    toggleSession,
    toggleShowClosed,
    toggleWatchedChat,
    toggleWatchedWorker,
    watchItems,
  } = controller;
  // A row gets a new renderer only when something a row shows or does has changed.
  return useCallback(
    ({ item }: ListRenderItemInfo<SessionListItem>) =>
      renderRow(item, {
        inspectRow,
        inspector,
        loadMore,
        loadingMore,
        moreError,
        openCopilot,
        openNativeSessions,
        openRecord,
        openWatchlistHref,
        openWorker,
        openWorkerRef,
        orchestratorWatchlistItems,
        remaining,
        removeWatchedEntry,
        removeWatchedOrchestratorItem,
        showClosed,
        toggleGroup,
        toggleHideIdleShells,
        toggleParent,
        toggleSession,
        toggleShowClosed,
        toggleWatchedChat,
        toggleWatchedWorker,
        watchItems,
      }),
    [
      inspectRow,
      inspector,
      loadMore,
      loadingMore,
      moreError,
      openCopilot,
      openNativeSessions,
      openRecord,
      openWatchlistHref,
      openWorker,
      openWorkerRef,
      orchestratorWatchlistItems,
      remaining,
      removeWatchedEntry,
      removeWatchedOrchestratorItem,
      showClosed,
      toggleGroup,
      toggleHideIdleShells,
      toggleParent,
      toggleSession,
      toggleShowClosed,
      toggleWatchedChat,
      toggleWatchedWorker,
      watchItems,
    ],
  );
}

function WorkersSubBarChrome({ controller }: { controller: WorkersController }) {
  const { collapsibleScroll } = controller;
  return (
    <>
      <CollapsibleSubBar
        scroll={collapsibleScroll}
        maxHeight={controller.measuredSubBarHeight}
        onMeasuredHeight={controller.setMeasuredSubBarHeight}
        style={styles.subBarPadding}
      >
        <WorkersSubBar
          facet={controller.facet}
          facetCounts={controller.facetCounts}
          kind={controller.kind}
          showsPanes={controller.showsPanes}
          workerFilter={controller.workerFilter}
          workerFilterOptions={controller.workerFilterOptions}
          sessionGroup={controller.sessionGroup}
          sessionQuery={controller.sessionQuery}
          searchError={controller.searchError}
          search={collapsibleScroll.search}
          onOpenFilters={controller.openFilterSheet}
          onChangeWorkerFilter={controller.setWorkerFilter}
          onChangeSessionGroup={controller.setSessionGroup}
          onChangeSessionQuery={controller.setSessionQuery}
        />
      </CollapsibleSubBar>
      <WorkersFilterSheet
        visible={controller.filterSheetOpen}
        facet={controller.facet}
        facetOptions={controller.facetOptions}
        kind={controller.kind}
        showsPanes={controller.showsPanes}
        workerFilter={controller.workerFilter}
        workerFilterOptions={controller.workerFilterOptions}
        hideIdleShells={controller.hideIdleShells}
        idleShellCount={controller.idleShellCount}
        sessionGroup={controller.sessionGroup}
        hasActiveFilters={
          controller.facet !== 'all' ||
          controller.kind !== 'all' ||
          controller.sessionQuery.trim().length > 0 ||
          controller.workerFilter !== 'adhoc' ||
          controller.hideIdleShells !== DEFAULT_HIDE_IDLE_SHELLS
        }
        onClose={controller.closeFilterSheet}
        onResetFilters={controller.resetFilters}
        onChangeFacet={controller.setFacet}
        onChangeKind={controller.setKind}
        onChangeWorkerFilter={controller.setWorkerFilter}
        onToggleHideIdleShells={controller.toggleHideIdleShells}
        onChangeSessionGroup={controller.setSessionGroup}
      />
    </>
  );
}

export function WorkersScreen() {
  useShownMarker('companion-screen-terminals');
  const insets = useSafeAreaInsets();
  const controller = useWorkersScreenController();
  const { collapsibleScroll } = controller;
  const renderItem = useWorkersRowRenderer(controller);

  const listHeader = useMemo(
    () => (
      <WorkersListHeader
        measuredSubBarHeight={controller.measuredSubBarHeight}
        scrollY={collapsibleScroll.scrollY}
        onTitleLayout={collapsibleScroll.onTitleLayout}
      />
    ),
    [collapsibleScroll.onTitleLayout, collapsibleScroll.scrollY, controller.measuredSubBarHeight],
  );

  const listEmpty = useMemo(
    () => <Text style={styles.emptyText}>{controller.emptyText}</Text>,
    [controller.emptyText],
  );

  const listContentContainerStyle = useMemo(
    () => [styles.listContent, { paddingBottom: styles.listContent.paddingBottom + insets.bottom }],
    [insets.bottom],
  );

  const headerRetrySlot = useMemo(
    () =>
      controller.needsRetry && controller.status === 'connected' ? (
        <Pressable
          style={styles.refreshButton}
          onPress={controller.handleRefresh}
          disabled={controller.refreshing}
        >
          <Text style={styles.refreshText}>{controller.refreshing ? 'Reading…' : 'Retry'}</Text>
        </Pressable>
      ) : null,
    [controller.handleRefresh, controller.needsRetry, controller.refreshing, controller.status],
  );

  return (
    <View testID="companion-screen-terminals" collapsable={false} style={styles.container}>
      {/* Sessions does not expose the global filter button, so suppress filter persistence errors here. */}
      <CollapsibleHeaderBar
        title="Sessions"
        scrollY={collapsibleScroll.scrollY}
        rightSlot={headerRetrySlot}
        showFilterError={false}
        onPressTitle={controller.scrollToTop}
        searchTrigger={collapsibleScroll.searchTrigger}
      />
      {controller.readObservations.length > 0 ? (
        <ResourceReadStatus observations={controller.readObservations} collapseWhenIdle />
      ) : null}
      {controller.error ? <Text style={styles.errorText}>{controller.error}</Text> : null}
      <View style={styles.listViewport}>
        <WorkersSubBarChrome controller={controller} />
        <AnimatedSessionsList
          ref={controller.listRef}
          data={controller.items}
          extraData={controller.listExtraData}
          getItemType={sessionItemType}
          keyExtractor={sessionItemKeyExtractor}
          renderItem={renderItem}
          onScroll={collapsibleScroll.scrollHandler}
          onContentSizeChange={collapsibleScroll.onContentSizeChange}
          onLayout={collapsibleScroll.onLayout}
          scrollEventThrottle={16}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={listEmpty}
          ListFooterComponent={WORKERS_LIST_FOOTER}
          contentContainerStyle={listContentContainerStyle}
        />
        <ScrollJumpControls
          scrollY={collapsibleScroll.scrollY}
          contentHeight={collapsibleScroll.contentHeight}
          viewportHeight={collapsibleScroll.viewportHeight}
          onScrollToTop={controller.scrollToTop}
          onScrollToBottom={controller.scrollToBottom}
          hasTabBar
        />
      </View>
    </View>
  );
}
