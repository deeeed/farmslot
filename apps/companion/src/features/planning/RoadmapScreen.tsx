import { Ionicons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import {
  ROADMAP_DELIVERY_FILTERS,
  ROADMAP_ITEM_STAGES,
  type RoadmapDeliverySummary,
  type RoadmapItem,
} from '@farmslot/protocol';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
} from '../../components/CollapsibleHeader';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { InlineSearchInput } from '../../components/InlineSearchInput';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import {
  type CollapsibleSearchBinding,
  useCollapsibleHeaderScroll,
} from '../../components/use-collapsible-header-scroll';
import { colors, fonts, radii, spacing } from '../../lib/theme';

import type { StageFilter, useRoadmapController } from './use-roadmap-controller';

type RoadmapScreenModel = ReturnType<typeof useRoadmapController>;

function RoadmapFilterBar({
  screen: { actions, state },
  search,
}: {
  screen: RoadmapScreenModel;
  search: CollapsibleSearchBinding;
}) {
  return (
    <View style={styles.filters}>
      <InlineSearchInput
        testID="companion-roadmap-search"
        value={state.search}
        onChangeText={actions.setSearch}
        placeholder="Search roadmap"
        search={search}
      />
      <FlatList
        horizontal
        showsHorizontalScrollIndicator={false}
        data={['all', ...ROADMAP_ITEM_STAGES] as StageFilter[]}
        keyExtractor={(entry) => entry}
        contentContainerStyle={styles.stageList}
        renderItem={({ item: option }) => (
          <Pressable
            style={[styles.stageChip, state.stage === option && styles.stageChipSelected]}
            onPress={() => actions.setStage(option)}
          >
            <Text style={[styles.stageText, state.stage === option && styles.stageTextSelected]}>
              {option}
            </Text>
          </Pressable>
        )}
      />
      <View style={styles.metaRow}>
        {ROADMAP_DELIVERY_FILTERS.map((option) => (
          <Pressable
            key={option}
            style={[styles.stageChip, state.deliveryFilter === option && styles.stageChipSelected]}
            onPress={() => actions.setDeliveryFilter(option)}
          >
            <Text
              style={[
                styles.stageText,
                state.deliveryFilter === option && styles.stageTextSelected,
              ]}
            >
              {option === 'all' ? 'All outcomes' : option}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export default function RoadmapScreen({ screen }: { screen: RoadmapScreenModel }) {
  const { actions, state } = screen;
  const [subBarHeight, setSubBarHeight] = useState(140);
  const scroll = useCollapsibleHeaderScroll({ subBarHeight, searchQuery: state.search });
  const renderCard = (item: RoadmapItem) => {
    const summary = state.delivery.find((entry) => entry.roadmapItemId === item.id);
    return (
      <Pressable key={item.id} style={styles.card} onPress={() => actions.openItem(item.id)}>
        <View style={styles.metaRow}>
          <Text style={styles.stage}>{item.stage}</Text>
          <Text style={styles.project}>{item.project}</Text>
          {summary ? (
            <Text style={[styles.delivery, deliveryStyle(summary.status)]}>{summary.status}</Text>
          ) : null}
        </View>
        <Text style={styles.ref}>{item.id}</Text>
        <Text style={styles.itemTitle} numberOfLines={3}>
          {item.title}
        </Text>
        {state.deliveredDetails
          .find((entry) => entry.roadmapItemId === item.id)
          ?.prs.map((pr) => (
            <Pressable
              key={pr.ref}
              disabled={!pr.url}
              onPress={() => pr.url && void actions.openPr(pr.url)}
            >
              <Text style={styles.stage}>{pr.ref}</Text>
            </Pressable>
          ))}
        <View style={styles.footer}>
          <Text style={styles.muted}>{item.promotion?.length ?? 0} backlog links</Text>
          {summary ? (
            <Text style={styles.muted}>
              {summary.runFamilyCount} runs · {summary.prCount} PRs
            </Text>
          ) : null}
          <Ionicons name="chevron-forward" size={17} color={colors.textMuted} />
        </View>
      </Pressable>
    );
  };

  return (
    <View style={styles.container}>
      <CollapsibleHeaderBar
        title="Roadmap"
        scrollY={scroll.scrollY}
        rightSlot={<HeaderFilterButton />}
        searchTrigger={scroll.searchTrigger}
      />
      <ResourceReadStatus
        observation={state.observation}
        label="roadmap"
        onRetry={() => void actions.refresh()}
        retryDisabled={!state.connected}
      />
      <View style={styles.viewport}>
        <CollapsibleSubBar
          scroll={scroll}
          maxHeight={subBarHeight}
          onMeasuredHeight={setSubBarHeight}
        >
          <RoadmapFilterBar screen={screen} search={scroll.search} />
        </CollapsibleSubBar>
        <Animated.FlatList
          data={state.deliveryView.undelivered}
          keyExtractor={(item) => item.id}
          onScroll={scroll.scrollHandler}
          scrollEventThrottle={16}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.list, { paddingBottom: state.bottomPadding }]}
          ListHeaderComponent={
            <View>
              <CollapsibleLargeTitle
                title="Roadmap"
                subtitle={`${state.deliveryView.items.length} planning items`}
                scrollY={scroll.scrollY}
                onLayout={scroll.onTitleLayout}
              />
              <View style={{ height: subBarHeight }} />
            </View>
          }
          ListEmptyComponent={
            state.loading ? (
              <ActivityIndicator color={colors.accent} />
            ) : state.deliveryView.items.length === 0 ? (
              <Text style={styles.empty}>No roadmap items in this scope.</Text>
            ) : undefined
          }
          renderItem={({ item }) => renderCard(item)}
          ListFooterComponent={
            state.deliveryFilter !== 'undelivered' ? (
              <View style={styles.deliveredGroup}>
                <Pressable
                  onPress={() => actions.setDeliveredExpanded(!state.deliveredExpanded)}
                  style={styles.metaRow}
                >
                  <Ionicons
                    name={state.deliveredExpanded ? 'chevron-down' : 'chevron-forward'}
                    size={17}
                    color={colors.textMuted}
                  />
                  <Text style={styles.itemTitle}>
                    Delivered ({state.deliveryView.delivered.length})
                  </Text>
                </Pressable>
                {state.deliveredExpanded ? (
                  <>
                    {state.deliveredLoading ? <ActivityIndicator color={colors.accent} /> : null}
                    {state.deliveredError ? (
                      <Text style={styles.error}>{state.deliveredError}</Text>
                    ) : null}
                    {state.deliveryView.delivered.map(renderCard)}
                  </>
                ) : null}
              </View>
            ) : undefined
          }
        />
      </View>
    </View>
  );
}

function deliveryStyle(status: RoadmapDeliverySummary['status']) {
  if (status === 'delivered') return { color: colors.statusOk };
  if (status === 'inconsistent') return { color: colors.statusFail };
  if (status === 'active' || status === 'partial') return { color: colors.statusWarn };
  return { color: colors.textMuted };
}

const styles = StyleSheet.create({
  container: { backgroundColor: colors.bgBase, flex: 1 },
  viewport: { flex: 1, overflow: 'hidden' },
  filters: { gap: spacing.md, paddingBottom: spacing.sm, paddingHorizontal: spacing.lg },
  stageList: { gap: spacing.sm },
  stageChip: {
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  stageChipSelected: { backgroundColor: colors.accent + '20', borderColor: colors.accent },
  stageText: { color: colors.textMuted, fontSize: fonts.sizeXs },
  stageTextSelected: { color: colors.accent, fontWeight: '900' },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm, paddingHorizontal: spacing.lg },
  // No top padding: the overlay filter bar lines up with the large title's measured bottom.
  list: { gap: spacing.md, paddingBottom: spacing.lg, paddingHorizontal: spacing.lg },
  empty: { color: colors.textMuted, fontSize: fonts.sizeSm, paddingVertical: spacing.xl },
  deliveredGroup: { gap: spacing.md, paddingVertical: spacing.md },
  card: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  metaRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  stage: {
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  project: { color: colors.textMuted, flex: 1, fontSize: fonts.sizeXs },
  delivery: { fontFamily: fonts.mono, fontSize: fonts.sizeXs, fontWeight: '900' },
  ref: { color: colors.textMuted, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  itemTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
    lineHeight: 20,
  },
  footer: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  muted: { color: colors.textMuted, flex: 1, fontSize: fonts.sizeXs },
});
