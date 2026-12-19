import type { ListRenderItemInfo } from '@shopify/flash-list';
import React, { useCallback, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';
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
import type { SessionListItem } from '../../lib/sessions-screen';
import { isNativeInWatchlist } from '../../store/watchlist-model';

import { CopilotPinnedCard } from './components/CopilotPinnedCard';
import { NativeGroupHeader, NativeSessionCard } from './components/NativeSessionCard';
import { OrchestratorWatchCard } from './components/OrchestratorWatchCard';
import { WatchEntryCard } from './components/WatchEntryCard';
import { WorkerRowCard } from './components/WorkerRowCard';
import {
  NativeSectionHeader,
  NodeHeaderRow,
  WatchlistSectionHeader,
  WindowHeaderRow,
} from './components/WorkersListHeaders';
import { WorkersSubBar } from './components/WorkersSubBar';
import { workersScreenStyles as styles } from './styles/workers-screen.styles';
import { useWorkersScreenController } from './use-workers-screen-controller';
import { sessionItemKeyExtractor, sessionItemType } from './workers-list-model';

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
}: {
  measuredSubBarHeight: number;
  scrollY: SharedValue<number>;
}) {
  return (
    <View>
      <View style={{ height: measuredSubBarHeight }} />
      <CollapsibleLargeTitle title="Sessions" scrollY={scrollY} />
    </View>
  );
});

function useWorkersRowRenderer(controller: WorkersController) {
  const {
    closedNativeCount,
    openCopilot,
    openNativeSession,
    openNativeSessions,
    openWatchlistHref,
    openWorker,
    openWorkerRef,
    orchestratorWatchlistItems,
    removeWatchedEntry,
    removeWatchedOrchestratorItem,
    showClosedNative,
    toggleSession,
    toggleShowClosedNative,
    toggleWatchedNativeSession,
    toggleWatchedWorker,
    watchItems,
  } = controller;

  return useCallback(
    ({ item }: ListRenderItemInfo<SessionListItem>) => {
      switch (item.type) {
        case 'copilot-pinned':
          return <CopilotPinnedCard card={item.card} onPress={openCopilot} />;
        case 'native-header':
          return (
            <NativeSectionHeader
              count={item.count}
              waitingCount={item.waitingCount ?? 0}
              closedNativeCount={closedNativeCount}
              showClosedNative={showClosedNative}
              onToggleShowClosed={toggleShowClosedNative}
              onNewNativeSession={openNativeSessions}
            />
          );
        case 'native-group':
          return <NativeGroupHeader label={item.label} rollup={item.rollup} groupKey={item.key} />;
        case 'native-session':
          return (
            <NativeSessionCard
              session={item.session}
              cue={item.cue}
              depth={item.depth ?? 0}
              lanes={item.lanes}
              watched={isNativeInWatchlist(
                orchestratorWatchlistItems,
                item.session.executionNodeId,
                item.session.id,
              )}
              onPress={openNativeSession}
              onToggleWatch={toggleWatchedNativeSession}
            />
          );
        case 'watch-header':
          return <WatchlistSectionHeader count={item.count} />;
        case 'orchestrator-watch':
          return (
            <OrchestratorWatchCard
              entry={item.entry}
              onOpenHref={openWatchlistHref}
              onRemove={removeWatchedOrchestratorItem}
            />
          );
        case 'watch-entry':
          return (
            <WatchEntryCard
              entry={item.entry}
              onOpen={openWorkerRef}
              onRemove={removeWatchedEntry}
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
              watched={isTmuxWorkerWatched(watchItems, item.worker.ref)}
              onOpen={openWorker}
              onToggleWatch={toggleWatchedWorker}
              onToggleSession={toggleSession}
            />
          );
      }
    },
    [
      closedNativeCount,
      openCopilot,
      openNativeSession,
      openNativeSessions,
      openWatchlistHref,
      openWorker,
      openWorkerRef,
      orchestratorWatchlistItems,
      removeWatchedEntry,
      removeWatchedOrchestratorItem,
      showClosedNative,
      toggleSession,
      toggleShowClosedNative,
      toggleWatchedNativeSession,
      toggleWatchedWorker,
      watchItems,
    ],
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
      />
    ),
    [collapsibleScroll.scrollY, controller.measuredSubBarHeight],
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
      />
      {controller.readObservations.length > 0 ? (
        <ResourceReadStatus observations={controller.readObservations} collapseWhenIdle />
      ) : null}
      {controller.error ? <Text style={styles.errorText}>{controller.error}</Text> : null}
      <View style={styles.listViewport}>
        <CollapsibleSubBar
          subBarOffset={collapsibleScroll.subBarOffset}
          maxHeight={controller.measuredSubBarHeight}
          onMeasuredHeight={controller.setMeasuredSubBarHeight}
          style={styles.subBarPadding}
        >
          <WorkersSubBar
            transportFilter={controller.transportFilter}
            transportOptions={controller.transportOptions}
            workerFilter={controller.workerFilter}
            workerFilterOptions={controller.workerFilterOptions}
            sessionGroup={controller.sessionGroup}
            sessionQuery={controller.sessionQuery}
            searchError={controller.searchError}
            onChangeTransportFilter={controller.setTransportFilter}
            onChangeWorkerFilter={controller.setWorkerFilter}
            onChangeSessionGroup={controller.setSessionGroup}
            onChangeSessionQuery={controller.setSessionQuery}
          />
        </CollapsibleSubBar>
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
