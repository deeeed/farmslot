import type { ListRenderItemInfo } from '@shopify/flash-list';
import React, { useCallback, useMemo, useState } from 'react';
import { type LayoutChangeEvent, View } from 'react-native';
import type { SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { RunListRow } from '@farmslot/protocol';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
} from '../../components/CollapsibleHeader';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { RunPipelineLiveContext } from '../../components/RunPipeline';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { useShownMarker } from '../../hooks/useShownMarker';
import { canArchiveCompanionRun } from '../../lib/run-archive';
import { baseStyles } from '../../lib/theme';
import { type WatchlistDestinationHref, type WatchlistItem } from '../../store/watchlist-model';
import { PendingDispatchBanner } from '../planning/PendingDispatchBanner';

import { FamilyHeader } from './components/FamilyHeader';
import { RunCard } from './components/RunCard';
import { RunsArchiveErrorBanner } from './components/RunsArchiveErrorBanner';
import { RunsEmptyState } from './components/RunsEmptyState';
import { RunsScopeBar } from './components/RunsScopeBar';
import { RunsReadStatus, RunsWatchlistRail } from './components/RunsWatchlistRail';
import { createOpenSwipeRowTracker } from './components/swipe-to-archive-model';
import { runsScreenStyles as styles } from './styles/runs-screen.styles';
import type { RunsListRow } from './runs-list-model';
import { useRunsScreenController } from './use-runs-screen-controller';

const AnimatedRunsList = createAnimatedFlashList<RunsListRow>();

function runsRowKeyExtractor(item: RunsListRow): string {
  return item.kind === 'family' ? `family:${item.group.familyId}` : `run:${item.run.id}`;
}

const RUNS_LIST_FOOTER = (
  <View
    testID="companion-screen-review-end"
    accessible
    collapsable={false}
    accessibilityLabel="End of Review queue"
    style={styles.captureEndMarker}
  />
);

type RunsController = ReturnType<typeof useRunsScreenController>;

const RunsListHeader = React.memo(function RunsListHeader({
  showScopeBar,
  measuredSubBarHeight,
  showWatchlistRail,
  listRuns,
  watchlistItems,
  watchlistStorageError,
  onPressWatchlistItem,
  onRemoveWatchlistItem,
  scopeSummary,
  scrollY,
  onTitleLayout,
}: {
  onTitleLayout: (event: LayoutChangeEvent) => void;
  showScopeBar: boolean;
  measuredSubBarHeight: number;
  showWatchlistRail: boolean;
  listRuns: readonly RunListRow[];
  watchlistItems: readonly WatchlistItem[];
  watchlistStorageError: string | null;
  onPressWatchlistItem: (href: WatchlistDestinationHref) => void;
  onRemoveWatchlistItem: (id: string) => void;
  scopeSummary: string;
  scrollY: SharedValue<number>;
}) {
  return (
    <View>
      <CollapsibleLargeTitle
        title="Runs"
        subtitle={scopeSummary}
        scrollY={scrollY}
        onLayout={onTitleLayout}
      />
      {showScopeBar ? <View style={{ height: measuredSubBarHeight }} /> : null}
      {showWatchlistRail ? (
        <RunsWatchlistRail
          runs={listRuns}
          watchlistItems={watchlistItems}
          storageError={watchlistStorageError}
          onPressItem={onPressWatchlistItem}
          onRemoveItem={onRemoveWatchlistItem}
          style={styles.watchlistHeaderRail}
        />
      ) : null}
    </View>
  );
});

function useRunsListRenderers(controller: RunsController) {
  const {
    archivingRunId,
    artifactAuthHeaders,
    confirmArchiveRun,
    gatewayUrl,
    handleToggleRunCardWatch,
    runsActionable,
    watchlistItems,
  } = controller;
  const [openRows] = useState(createOpenSwipeRowTracker);

  const watchedRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of watchlistItems) {
      if (item.kind === 'run' && item.runId) ids.add(item.runId);
    }
    return ids;
  }, [watchlistItems]);

  const getItemType = useCallback(
    (item: RunsListRow) =>
      item.kind === 'family'
        ? 'family'
        : canArchiveCompanionRun(item.run, runsActionable)
          ? 'run-swipeable'
          : 'run',
    [runsActionable],
  );

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<RunsListRow>) =>
      item.kind === 'family' ? (
        <FamilyHeader
          group={item.group}
          familyIndex={item.familyIndex}
          familyCount={item.familyCount}
        />
      ) : (
        <RunCard
          run={item.run}
          familyRunIndex={item.familyRunIndex}
          familyRunCount={item.familyRunCount}
          isFamilyRoot={item.isFamilyRoot}
          isLastFamilyRun={item.isLastFamilyRun}
          gatewayUrl={gatewayUrl}
          artifactAuthHeaders={artifactAuthHeaders}
          canArchive={canArchiveCompanionRun(item.run, runsActionable)}
          archiving={archivingRunId === item.run.id}
          watched={watchedRunIds.has(item.run.id)}
          openRows={openRows}
          onToggleWatch={handleToggleRunCardWatch}
          onArchive={confirmArchiveRun}
        />
      ),
    [
      archivingRunId,
      artifactAuthHeaders,
      confirmArchiveRun,
      gatewayUrl,
      handleToggleRunCardWatch,
      openRows,
      runsActionable,
      watchedRunIds,
    ],
  );

  return { getItemType, renderRow, closeOpenRow: openRows.closeOpenRow };
}

function RunsListSection({
  controller,
  bottomInset,
}: {
  controller: RunsController;
  bottomInset: number;
}) {
  const { collapsibleScroll } = controller;
  const { getItemType, renderRow, closeOpenRow } = useRunsListRenderers(controller);

  const listHeader = useMemo(
    () => (
      <RunsListHeader
        showScopeBar={controller.showScopeBar}
        measuredSubBarHeight={controller.measuredSubBarHeight}
        showWatchlistRail={controller.showWatchlistRail}
        listRuns={controller.listRuns}
        watchlistItems={controller.watchlistItems}
        watchlistStorageError={controller.watchlistStorageError}
        onPressWatchlistItem={controller.handleOpenWatchlistItem}
        onRemoveWatchlistItem={controller.removeWatchItem}
        scopeSummary={controller.scopeSummary}
        scrollY={collapsibleScroll.scrollY}
        onTitleLayout={collapsibleScroll.onTitleLayout}
      />
    ),
    [
      collapsibleScroll.onTitleLayout,
      collapsibleScroll.scrollY,
      controller.handleOpenWatchlistItem,
      controller.listRuns,
      controller.measuredSubBarHeight,
      controller.removeWatchItem,
      controller.scopeSummary,
      controller.showScopeBar,
      controller.showWatchlistRail,
      controller.watchlistItems,
      controller.watchlistStorageError,
    ],
  );

  const listContentContainerStyle = useMemo(
    () => [styles.listContent, { paddingBottom: styles.listContent.paddingBottom + bottomInset }],
    [bottomInset],
  );

  return (
    <RunPipelineLiveContext.Provider value={controller.focused}>
      <AnimatedRunsList
        ref={controller.listRef}
        data={controller.runRows}
        extraData={controller.listExtraData}
        getItemType={getItemType}
        keyExtractor={runsRowKeyExtractor}
        renderItem={renderRow}
        onScroll={collapsibleScroll.scrollHandler}
        onScrollBeginDrag={closeOpenRow}
        onContentSizeChange={collapsibleScroll.onContentSizeChange}
        onLayout={collapsibleScroll.onLayout}
        scrollEventThrottle={16}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={listHeader}
        contentContainerStyle={listContentContainerStyle}
        ListFooterComponent={RUNS_LIST_FOOTER}
      />
      <ScrollJumpControls
        scrollY={collapsibleScroll.scrollY}
        contentHeight={collapsibleScroll.contentHeight}
        viewportHeight={collapsibleScroll.viewportHeight}
        onScrollToTop={controller.scrollToTop}
        onScrollToBottom={controller.scrollToBottom}
        hasTabBar
      />
    </RunPipelineLiveContext.Provider>
  );
}

export function RunsScreen() {
  useShownMarker('companion-screen-review');
  const insets = useSafeAreaInsets();
  const controller = useRunsScreenController();
  const isEmpty = controller.runRows.length === 0;

  return (
    <View testID="companion-screen-review" collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Runs"
        scrollY={controller.collapsibleScroll.scrollY}
        alwaysShowTitle={isEmpty}
        rightSlot={<HeaderFilterButton />}
        onPressTitle={isEmpty ? undefined : controller.scrollToTop}
        searchTrigger={
          controller.showScopeBar && !isEmpty
            ? controller.collapsibleScroll.searchTrigger
            : undefined
        }
      />
      <RunsReadStatus />
      {controller.archiveError ? (
        <RunsArchiveErrorBanner
          message={controller.archiveError}
          onDismiss={controller.dismissArchiveError}
        />
      ) : null}
      <View style={styles.listViewport}>
        {controller.showScopeBar ? (
          <CollapsibleSubBar
            scroll={controller.collapsibleScroll}
            maxHeight={controller.measuredSubBarHeight}
            onMeasuredHeight={controller.setMeasuredSubBarHeight}
            overlay={!isEmpty}
          >
            <RunsScopeBar
              scopeSummary={controller.scopeSummary}
              runFilterCount={controller.runFilterCount}
              runsTab={controller.runsTab}
              searchQuery={controller.searchQuery}
              onOpenFilters={controller.handleOpenFilters}
              onOpenEvals={controller.handleOpenEvals}
              onChangeScope={controller.handleChangeScope}
              onChangeSearchQuery={controller.setSearchQuery}
              search={controller.collapsibleScroll.search}
            />
            {controller.runsTab === 'active' ? <PendingDispatchBanner /> : null}
          </CollapsibleSubBar>
        ) : null}
        {isEmpty && controller.showWatchlistRail ? (
          <RunsWatchlistRail
            runs={controller.listRuns}
            watchlistItems={controller.watchlistItems}
            storageError={controller.watchlistStorageError}
            onPressItem={controller.handleOpenWatchlistItem}
            onRemoveItem={controller.removeWatchItem}
            style={styles.watchlistEmptyRail}
          />
        ) : null}
        {isEmpty ? (
          <RunsEmptyState
            emptyState={controller.emptyState}
            recentFamilies={controller.recentFamilyShortcuts}
            bottomInset={insets.bottom}
            gatewayUrl={controller.gatewayUrl}
            artifactAuthHeaders={controller.artifactAuthHeaders}
            onClearSearch={controller.handleClearSearch}
            onClearFilters={controller.clearFilters}
            onShowCompleted={controller.openHistory}
          />
        ) : (
          <RunsListSection controller={controller} bottomInset={insets.bottom} />
        )}
      </View>
    </View>
  );
}
