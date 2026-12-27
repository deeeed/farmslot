import React from 'react';
import { RefreshControl, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { GestureProofSurface } from '../../components/GestureProofSurface';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { colors } from '../../lib/theme';

import { DatasetsSection } from './components/DatasetsSection';
import { LaunchSheet } from './components/LaunchSheet';
import { LiveSection } from './components/LiveSection';
import { ScorecardsSection } from './components/ScorecardsSection';
import { evalsStyles as styles } from './styles/evals.styles';
import type { EvalsResultsMode, EvalsScreenModel, EvalsSegment } from './use-evals-controller';

const SEGMENTS: readonly { value: EvalsSegment; label: string; testID: string }[] = [
  { value: 'datasets', label: 'Datasets', testID: 'evals-segment-datasets' },
  { value: 'results', label: 'Live & Scorecards', testID: 'evals-segment-results' },
];
const MODES: readonly { value: EvalsResultsMode; label: string; testID: string }[] = [
  { value: 'live', label: 'Live matrix', testID: 'evals-mode-live' },
  { value: 'eval', label: 'Scorecards', testID: 'evals-mode-scorecards' },
];

function EvalsBody(model: EvalsScreenModel) {
  const { state, actions } = model;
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
  return (
    <>
      <SegmentedControl size="sm" options={MODES} value={state.mode} onChange={actions.setMode} />
      {state.mode === 'live' ? <LiveSection {...model} /> : <ScorecardsSection {...model} />}
    </>
  );
}

export function EvalsScreen(model: EvalsScreenModel) {
  const { state, actions } = model;
  const scroll = useCollapsibleHeaderScroll();
  const observation =
    state.segment === 'results' ? state.bench : state.datasetId ? state.detail : state.list;
  return (
    <View style={styles.page}>
      <CollapsibleHeaderBar
        title="Evals"
        scrollY={scroll.scrollY}
        leftSlot={<FallbackHeaderBack fallbackHref="/(tabs)/advanced" />}
      />
      {observation.data ? (
        <ResourceReadStatus
          observation={observation}
          label="evals"
          onRetry={actions.refresh}
          collapseWhenIdle
        />
      ) : null}
      <Animated.ScrollView
        testID="companion-screen-evals"
        style={styles.scroll}
        onScroll={scroll.scrollHandler}
        scrollEventThrottle={16}
        contentContainerStyle={[styles.content, { paddingBottom: state.bottomPadding }]}
        refreshControl={
          <RefreshControl
            refreshing={state.refreshing}
            onRefresh={actions.refresh}
            tintColor={colors.accent}
          />
        }
      >
        <CollapsibleLargeTitle title="Evals" scrollY={scroll.scrollY} />
        <SegmentedControl options={SEGMENTS} value={state.segment} onChange={actions.setSegment} />
        <EvalsBody {...model} />
        <GestureProofSurface />
      </Animated.ScrollView>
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
