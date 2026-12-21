import React from 'react';
import { ActivityIndicator, Pressable, RefreshControl, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { colors } from '../../lib/theme';

import { AnalyticsControls } from './components/AnalyticsControls';
import { CostSections } from './components/CostSections';
import { OpsSections } from './components/OpsSections';
import { analyticsStyles as styles } from './styles/analytics.styles';
import type { AnalyticsScreenModel } from './use-analytics-controller';

function AnalyticsBodyView({ state, actions }: AnalyticsScreenModel) {
  const { body } = state;
  if (body.kind === 'cost')
    return (
      <CostSections
        cost={body.cost}
        projects={state.selection.projects}
        metric={state.metric}
        actions={actions}
      />
    );
  if (body.kind === 'ops') return <OpsSections result={body.result} />;
  if (body.kind === 'loading')
    return (
      <View testID="analytics-loading" style={styles.message}>
        <ActivityIndicator color={colors.accent} />
        <Text style={styles.muted}>Loading analytics…</Text>
      </View>
    );
  return (
    <View
      testID={`analytics-${body.tone}`}
      accessibilityRole={body.tone === 'error' ? 'alert' : undefined}
      style={styles.message}
    >
      <Text style={[styles.messageTitle, body.tone === 'error' && styles.errorText]}>
        {body.title}
      </Text>
      {body.detail ? <Text style={styles.messageDetail}>{body.detail}</Text> : null}
      {body.retry ? (
        <Pressable
          testID="analytics-retry"
          accessibilityRole="button"
          style={styles.button}
          onPress={actions.retry}
        >
          <Text style={styles.buttonText}>Retry</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function AnalyticsScreen(screen: AnalyticsScreenModel) {
  const { state, actions } = screen;
  const scroll = useCollapsibleHeaderScroll();
  return (
    <View style={styles.page}>
      <CollapsibleHeaderBar
        title="Usage & cost"
        scrollY={scroll.scrollY}
        leftSlot={<FallbackHeaderBack fallbackHref="/(tabs)/advanced" />}
      />
      {state.observation.data ? (
        <ResourceReadStatus
          observation={state.observation}
          label="analytics"
          onRetry={actions.retry}
          collapseWhenIdle
        />
      ) : null}
      <Animated.ScrollView
        testID="companion-screen-analytics"
        style={styles.scroll}
        onScroll={scroll.scrollHandler}
        scrollEventThrottle={16}
        contentContainerStyle={[styles.content, { paddingBottom: state.bottomPadding }]}
        refreshControl={
          <RefreshControl
            refreshing={state.refreshing}
            onRefresh={actions.pullToRefresh}
            tintColor={colors.accent}
          />
        }
      >
        <CollapsibleLargeTitle title="Usage & cost" scrollY={scroll.scrollY} />
        <AnalyticsControls state={state} actions={actions} />
        <AnalyticsBodyView state={state} actions={actions} />
      </Animated.ScrollView>
    </View>
  );
}
