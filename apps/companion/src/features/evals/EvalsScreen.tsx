import type { FlashListRef, ListRenderItemInfo } from '@shopify/flash-list';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, Text, View } from 'react-native';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
} from '../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { GestureProofSurface } from '../../components/GestureProofSurface';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { colors } from '../../lib/theme';

import { CaseJumpSheet } from './components/CaseJumpSheet';
import { DatasetsSection } from './components/DatasetsSection';
import { EvalsFilterBadge } from './components/EvalsFilterStatus';
import { EvalsSubBar, MODE_HINTS } from './components/EvalsSubBar';
import { LaunchSheet } from './components/LaunchSheet';
import { LiveRow, LiveSectionHeader } from './components/LiveSection';
import { ScorecardsSection } from './components/ScorecardsSection';
import { evalsStyles as styles } from './styles/evals.styles';
import type { EvalsLiveItem } from './evals-lists';
import type { EvalsScreenModel } from './use-evals-controller';

/** Until the first layout: navigation, search and one line of chips. */
const ESTIMATED_SUB_BAR_HEIGHT = 124;

const AnimatedEvalsList = createAnimatedFlashList<EvalsLiveItem>();
const itemKey = ({ key }: EvalsLiveItem) => key;
const itemType = ({ kind }: EvalsLiveItem) => kind;
const NO_ITEMS: EvalsLiveItem[] = [];

/** What stands above the live rows; every other section is short enough to be only this. */
function EvalsBody(model: EvalsScreenModel) {
  const { state } = model;
  if (state.segment === 'datasets')
    return (
      <>
        {state.planProblems.map((problem) => (
          <Text key={problem} testID="evals-plan-refused" style={styles.warn}>
            {problem}
          </Text>
        ))}
        <DatasetsSection {...model} />
      </>
    );
  return state.mode === 'live' ? (
    <LiveSectionHeader {...model} />
  ) : (
    <ScorecardsSection {...model} />
  );
}

/** The scroll position and the sub-bar that slides away with it, reset whenever the list changes. */
function useEvalsScroll({ state, filters }: EvalsScreenModel) {
  const scrollRef = useRef<FlashListRef<EvalsLiveItem>>(null);
  const [subBarHeight, setSubBarHeight] = useState(ESTIMATED_SUB_BAR_HEIGHT);
  const scroll = useCollapsibleHeaderScroll({ subBarHeight, searchQuery: filters.search });
  const { reset } = scroll;
  const listKey = JSON.stringify([
    state.openList,
    state.datasetId,
    state.grouping,
    filters.search,
    // Only choices in force: a group that appears with late data is not a new list.
    filters.groups
      .map((group) => [group.field.key, filters.value(group)])
      .filter(([, value]) => value),
  ]);
  useEffect(() => {
    scrollRef.current?.scrollToOffset({ offset: 0, animated: false });
    reset();
  }, [listKey, reset]);
  const scrollToTop = useCallback(
    () => scrollRef.current?.scrollToOffset({ offset: 0, animated: true }),
    [],
  );
  const scrollToBottom = useCallback(() => scrollRef.current?.scrollToEnd({ animated: true }), []);
  return { scroll, scrollRef, subBarHeight, setSubBarHeight, scrollToTop, scrollToBottom };
}

/** The large title that scrolls away, the room its sub-bar covers, and the section's own body. */
function EvalsListTop({
  model,
  scroll,
  subBarHeight,
}: Pick<ReturnType<typeof useEvalsScroll>, 'scroll' | 'subBarHeight'> & {
  model: EvalsScreenModel;
}) {
  const { segment, mode } = model.state;
  return (
    <View style={styles.section}>
      <View>
        <CollapsibleLargeTitle
          title="Evals"
          scrollY={scroll.scrollY}
          style={styles.largeTitle}
          onLayout={scroll.onTitleLayout}
        />
        <View style={{ height: subBarHeight }} />
        {segment === 'results' ? (
          <Text testID="evals-mode-hint" style={styles.hint}>
            {MODE_HINTS[mode]}
          </Text>
        ) : null}
      </View>
      <EvalsBody {...model} />
    </View>
  );
}

/** Picking a case from the sheet opens it and brings its heading right below the sub-bar. */
function useCaseJump(
  { state, actions }: EvalsScreenModel,
  scroll: ReturnType<typeof useEvalsScroll>,
) {
  const [jumping, setJumping] = useState(false);
  const { scrollRef, subBarHeight } = scroll;
  const { live } = state.rows;
  const pick = (id: string) => {
    setJumping(false);
    actions.setGroupOpen(id, true);
    // Opening a group adds rows after its heading, which keeps its place.
    const index = live.findIndex(({ key }) => key === id);
    if (index >= 0)
      void scrollRef.current?.scrollToIndex({ index, animated: false, viewOffset: -subBarHeight });
  };
  return { jumping, pick, open: () => setJumping(true), close: () => setJumping(false) };
}

export function EvalsScreen(model: EvalsScreenModel) {
  const { state, filters, actions } = model;
  const position = useEvalsScroll(model);
  const { scroll, scrollRef, subBarHeight, setSubBarHeight, scrollToTop, scrollToBottom } =
    position;
  const jump = useCaseJump(model, position);
  const latest = useRef(actions);
  latest.current = actions;
  // The controller makes new actions on every render; a row must not follow each of them.
  const rowActions = useMemo<typeof actions>(
    () => ({
      ...latest.current,
      openRun: (id) => latest.current.openRun(id),
      openFamily: (id) => latest.current.openFamily(id),
      setGroupOpen: (id, open) => latest.current.setGroupOpen(id, open),
    }),
    [],
  );
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<EvalsLiveItem>) => <LiveRow item={item} actions={rowActions} />,
    [rowActions],
  );
  const observation =
    state.segment === 'results' ? state.bench : state.datasetId ? state.detail : state.list;
  return (
    <View style={styles.page}>
      <CollapsibleHeaderBar
        title="Evals"
        scrollY={scroll.scrollY}
        leftSlot={<FallbackHeaderBack fallbackHref="/(tabs)/advanced" />}
        rightSlot={
          <EvalsFilterBadge
            count={filters.count}
            onShow={scrollToTop}
            onClear={actions.clearFilters}
          />
        }
        onPressTitle={scrollToTop}
        searchTrigger={scroll.searchTrigger}
      />
      {observation.data ? (
        <ResourceReadStatus
          observation={observation}
          label="evals"
          onRetry={actions.refresh}
          collapseWhenIdle
        />
      ) : null}
      <View style={styles.viewport}>
        <CollapsibleSubBar
          scroll={scroll}
          maxHeight={subBarHeight}
          onMeasuredHeight={setSubBarHeight}
        >
          <EvalsSubBar model={model} search={scroll.search} onJump={jump.open} />
        </CollapsibleSubBar>
        <AnimatedEvalsList
          ref={scrollRef}
          testID="companion-screen-evals"
          data={state.openList === 'live' ? state.rows.live : NO_ITEMS}
          keyExtractor={itemKey}
          getItemType={itemType}
          renderItem={renderItem}
          style={styles.scroll}
          onScroll={scroll.scrollHandler}
          onContentSizeChange={scroll.onContentSizeChange}
          onLayout={scroll.onLayout}
          scrollEventThrottle={16}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.content, { paddingBottom: state.bottomPadding }]}
          refreshControl={
            <RefreshControl
              refreshing={state.refreshing}
              onRefresh={actions.refresh}
              tintColor={colors.accent}
            />
          }
          ListHeaderComponent={
            <EvalsListTop model={model} scroll={scroll} subBarHeight={subBarHeight} />
          }
          ListFooterComponent={<GestureProofSurface />}
        />
        <ScrollJumpControls
          scrollY={scroll.scrollY}
          contentHeight={scroll.contentHeight}
          viewportHeight={scroll.viewportHeight}
          onScrollToTop={scrollToTop}
          onScrollToBottom={scrollToBottom}
          hasTabBar
        />
      </View>
      <CaseJumpSheet
        visible={jump.jumping}
        title={state.grouping === 'case' ? 'Jump to case' : 'Jump to batch'}
        groups={state.rows.groups}
        onPick={jump.pick}
        onClose={jump.close}
      />
      <LaunchSheet
        visible={state.launching}
        data={state.detail.data}
        plan={state.plan}
        planKey={state.planKey}
        onClose={actions.closeLaunch}
        onLaunched={actions.showLive}
      />
    </View>
  );
}
