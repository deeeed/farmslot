import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshControl, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
} from '../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { GestureProofSurface } from '../../components/GestureProofSurface';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { colors } from '../../lib/theme';

import { DatasetsSection } from './components/DatasetsSection';
import { EvalsFilterBadge } from './components/EvalsFilterStatus';
import { EvalsSubBar } from './components/EvalsSubBar';
import { LaunchSheet } from './components/LaunchSheet';
import { LiveSection } from './components/LiveSection';
import { ScorecardsSection } from './components/ScorecardsSection';
import { evalsStyles as styles } from './styles/evals.styles';
import type { EvalsScreenModel } from './use-evals-controller';

/** Until the first layout: navigation, search and one line of chips. */
const ESTIMATED_SUB_BAR_HEIGHT = 124;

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
  return state.mode === 'live' ? <LiveSection {...model} /> : <ScorecardsSection {...model} />;
}

/** The scroll position and the sub-bar that slides away with it, reset whenever the list changes. */
function useEvalsScroll({ state, filters }: EvalsScreenModel) {
  const scrollRef = useRef<React.ComponentRef<typeof Animated.ScrollView>>(null);
  const [subBarHeight, setSubBarHeight] = useState(ESTIMATED_SUB_BAR_HEIGHT);
  const scroll = useCollapsibleHeaderScroll({ subBarHeight, searchQuery: filters.search });
  const { reset } = scroll;
  const listKey = JSON.stringify([
    state.openList,
    state.datasetId,
    filters.search,
    // Only choices in force: a group that appears with late data is not a new list.
    filters.groups
      .map((group) => [group.field.key, filters.value(group)])
      .filter(([, value]) => value),
  ]);
  useEffect(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: false });
    reset();
  }, [listKey, reset]);
  const scrollToTop = useCallback(() => scrollRef.current?.scrollTo({ y: 0, animated: true }), []);
  const scrollToBottom = useCallback(() => scrollRef.current?.scrollToEnd({ animated: true }), []);
  return { scroll, scrollRef, subBarHeight, setSubBarHeight, scrollToTop, scrollToBottom };
}

export function EvalsScreen(model: EvalsScreenModel) {
  const { state, filters, actions } = model;
  const { scroll, scrollRef, subBarHeight, setSubBarHeight, scrollToTop, scrollToBottom } =
    useEvalsScroll(model);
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
          <EvalsSubBar model={model} search={scroll.search} />
        </CollapsibleSubBar>
        <Animated.ScrollView
          ref={scrollRef}
          testID="companion-screen-evals"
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
        >
          <View>
            <CollapsibleLargeTitle
              title="Evals"
              scrollY={scroll.scrollY}
              style={styles.largeTitle}
              onLayout={scroll.onTitleLayout}
            />
            <View style={{ height: subBarHeight }} />
          </View>
          <EvalsBody {...model} />
          <GestureProofSurface />
        </Animated.ScrollView>
        <ScrollJumpControls
          scrollY={scroll.scrollY}
          contentHeight={scroll.contentHeight}
          viewportHeight={scroll.viewportHeight}
          onScrollToTop={scrollToTop}
          onScrollToBottom={scrollToBottom}
          hasTabBar
        />
      </View>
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
