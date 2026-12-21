import type { FlashListRef } from '@shopify/flash-list';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import type { SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  Methods,
  type PRListResult,
  type PRStatus,
  type RunCreateResult,
  type SourceSelection,
  viewChoiceField,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import { useSharedViewSelection } from '../features/quick-actions/QuickActionsProvider';
import { SourceStatusSection } from '../features/sources/SourceStatusSection';
import { useResourceQuery } from '../hooks/useResourceQuery';
import {
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
} from '../lib/artifact-url';
import { currentFarmConnection } from '../lib/connection-authority';
import { showConfirm, toast } from '../lib/feedback';
import {
  buildPRDashboardRows,
  buildPRDashboardScope,
  filterDashboardPRs,
  type PRDashboardRow,
  type PRDashboardSortMode,
} from '../lib/pr-dashboard';
import { getResourceCache } from '../lib/resource-cache';
import { useSafeIsFocused } from '../lib/safe-navigation-focus';
import { baseStyles, colors, fonts, radii, spacing } from '../lib/theme';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';
import {
  artifactFilterParamForWorkspaceNav,
  familySectionRouteContextParams,
  targetWorkspaceRouteContextParams,
  workspaceRouteContextParams,
} from '../lib/workspace-navigation';
import { useConnectionStore } from '../store/connection';
import { useFilterStore } from '../store/filters';
import { useHeldConnection } from '../store/held-connection';
import { usePRStore } from '../store/prs';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  createAnimatedFlashList,
} from './CollapsibleHeader';
import { HeaderFilterButton } from './HeaderFilterButton';
import { PRCard, type PRCardAction, PRFreshnessLabel, prNeedsAttention } from './PRCard';
import { ResourceReadStatus } from './ResourceReadStatus';
import { ScrollJumpControls } from './ScrollJumpControls';
import { useCollapsibleHeaderScroll } from './use-collapsible-header-scroll';
import { useViewChoice } from './view-state';

const AnimatedPRList = createAnimatedFlashList<PRDashboardRow>();

type PRFilter = 'attention' | 'active' | 'ready' | 'all';

const FILTERS: Array<{ id: PRFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Attention' },
  { id: 'active', label: 'Active' },
  { id: 'ready', label: 'Ready' },
];

const PR_LIST_TIMEOUT_MS = 30_000;
const EMPTY_PRS: PRStatus[] = [];
const prListQuery = resourceQuery<PRListResult>(Methods.PR_LIST);
const screenshotMode = process.env.EXPO_PUBLIC_STORE_SCREENSHOTS === '1';

function prMatchesFilter(pr: PRStatus, filter: PRFilter): boolean {
  switch (filter) {
    case 'attention':
      return prNeedsAttention(pr);
    case 'active':
      return ['WORKING', 'IN_REVIEW', 'NEEDS_ATTENTION'].includes(pr.recommendation);
    case 'ready':
      return ['READY', 'WAITING_FOR_MERGE'].includes(pr.recommendation);
    case 'all':
      return true;
    default:
      return true;
  }
}

function routeParamString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function parseRoutePR(value: string | string[] | undefined): number | null {
  const normalized = routeParamString(value).trim();
  if (!normalized) return null;
  const parsed = Number(normalized.replace(/^#/, ''));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function matchesFocusedPR(pr: PRStatus, prNumber: number | null, repo: string): boolean {
  if (!prNumber || pr.pr !== prNumber) return false;
  return !repo || pr.repo === repo;
}

function ensureFocusedPRVisible(visible: PRStatus[], focused: PRStatus | null): PRStatus[] {
  if (!focused) return visible;
  const remaining = visible.filter((pr) => pr.repo !== focused.repo || pr.pr !== focused.pr);
  return [focused, ...remaining];
}

async function openGithubPR(pr: PRStatus): Promise<void> {
  const url = `https://github.com/${pr.repo}/pull/${pr.pr}`;
  const supported = await Linking.canOpenURL(url);
  if (!supported) throw new Error(`Cannot open ${url}`);
  await Linking.openURL(url);
}

export function PRDashboardScreen() {
  const {
    pr: focusedPRParam,
    repo: focusedRepoParam,
    workspace,
    decisionKind,
  } = useLocalSearchParams<{
    pr?: string | string[];
    repo?: string | string[];
    workspace?: string | string[];
    decisionKind?: string | string[];
  }>();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const focused = useSafeIsFocused();
  const client = useConnectionStore((s) => s.client);
  const status = useConnectionStore((s) => s.status);
  const heldConnected = useHeldConnection();
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const globalFilters = useFilterStore((s) => s.filters);
  const clearGlobalFilters = useFilterStore((s) => s.clearAll);
  const access = useWorkspaceRenderAccess();
  const observePRs = !screenshotMode && access === 'farm' && focused;
  const liveCanonicalObservation = useResourceQuery(observePRs ? prListQuery : undefined);
  const lastFocusedObservation = useRef<{
    epoch: number;
    observation: ResourceQueryState<PRListResult>;
  }>({ epoch: authorityEpoch, observation: liveCanonicalObservation });
  if (observePRs || lastFocusedObservation.current.epoch !== authorityEpoch) {
    lastFocusedObservation.current = {
      epoch: authorityEpoch,
      observation: liveCanonicalObservation,
    };
  }
  const canonicalObservation = observePRs
    ? liveCanonicalObservation
    : lastFocusedObservation.current.observation;
  const fixturePRs = usePRStore((state) => (screenshotMode ? state.prs : EMPTY_PRS));
  const fixtureObservation = useMemo<ResourceQueryState<PRListResult>>(
    () => ({ status: 'ready', data: { prs: fixturePRs } }),
    [fixturePRs],
  );
  const observation = screenshotMode ? fixtureObservation : canonicalObservation;
  const prs = observation.data?.prs ?? EMPTY_PRS;
  const loading = observation.status === 'loading';
  const [filter, setFilter] = useViewChoice(
    viewChoiceField<PRFilter>('prFilter', 'all', ['attention', 'active', 'ready', 'all']),
  );
  const [sortMode, setSortMode] = useViewChoice(
    viewChoiceField<PRDashboardSortMode>('prSort', 'group', ['group', 'date']),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const checking = useRef<symbol | null>(null);
  useEffect(() => {
    checking.current = null;
    setRefreshing(false);
    setCommandError(null);
  }, [authorityEpoch]);
  const [dispatchingKey, setDispatchingKey] = useState<string | null>(null);
  const [sourceSelections, setSourceSelections] = useState<SourceSelection[]>([]);
  const [sourceSelectionRefusal, setSourceSelectionRefusal] = useState<string | undefined>();
  const focusedPRNumber = parseRoutePR(focusedPRParam);
  const focusedRepo = routeParamString(focusedRepoParam).trim();
  useSharedViewSelection(
    useMemo(
      () => ({
        pathname: '/prs',
        params: {
          pr: routeParamString(focusedPRParam),
          repo: focusedRepo,
          nativeFilter: filter,
          prSort: sortMode,
        },
      }),
      [focusedPRParam, focusedRepo, filter, sortMode],
    ),
  );
  const prWorkspaceRouteContext = useMemo(
    () =>
      workspaceRouteContextParams(
        routeParamString(workspace),
        routeParamString(decisionKind),
        'pr',
      ),
    [decisionKind, workspace],
  );
  const diffRouteContext = useMemo(
    () => targetWorkspaceRouteContextParams('diff', prWorkspaceRouteContext.decisionKind),
    [prWorkspaceRouteContext.decisionKind],
  );

  const checkGitHub = useCallback(async () => {
    if (!client || checking.current) return;
    const isCurrent = currentFarmConnection(client);
    if (!isCurrent()) return;
    const ticket = Symbol();
    checking.current = ticket;
    setRefreshing(true);
    setCommandError(null);
    try {
      // Explicit source check. Its notification, not this reply, updates the shared list.
      await client.request<PRListResult>(Methods.PR_LIST, { force: true }, PR_LIST_TIMEOUT_MS);
    } catch (err) {
      if (!isCurrent()) return;
      setCommandError(`Failed to check GitHub: ${(err as Error).message}`);
    } finally {
      if (checking.current === ticket) {
        checking.current = null;
        setRefreshing(false);
      }
    }
  }, [client]);
  const retryRead = useCallback(() => {
    if (!client || !observation.error || !currentFarmConnection(client)()) return;
    return getResourceCache()?.retry(prListQuery);
  }, [client, observation.error]);

  const commandCenterPRs = useMemo(
    () => filterDashboardPRs(prs, globalFilters),
    [globalFilters, prs],
  );
  const scope = useMemo(() => buildPRDashboardScope(prs, globalFilters), [globalFilters, prs]);
  const focusedPR = useMemo(
    () => prs.find((pr) => matchesFocusedPR(pr, focusedPRNumber, focusedRepo)) ?? null,
    [focusedPRNumber, focusedRepo, prs],
  );
  const focusHiddenByFilters =
    Boolean(focusedPR) &&
    !commandCenterPRs.some(
      (pr) => focusedPR && pr.repo === focusedPR.repo && pr.pr === focusedPR.pr,
    );
  const counts = useMemo(
    () => ({
      attention: commandCenterPRs.filter(prNeedsAttention).length,
      active: commandCenterPRs.filter((pr) => prMatchesFilter(pr, 'active')).length,
      ready: commandCenterPRs.filter((pr) => prMatchesFilter(pr, 'ready')).length,
      all: commandCenterPRs.length,
    }),
    [commandCenterPRs],
  );
  const visiblePRs = useMemo(
    () =>
      ensureFocusedPRVisible(
        commandCenterPRs.filter((pr) => prMatchesFilter(pr, filter)),
        focusedPR,
      ),
    [commandCenterPRs, filter, focusedPR],
  );
  const visibleRows = useMemo(
    () => buildPRDashboardRows(visiblePRs, sortMode),
    [sortMode, visiblePRs],
  );

  const handleOpenGithub = useCallback((pr: PRStatus) => {
    openGithubPR(pr).catch((err: Error) => toast.error('Cannot open GitHub', err.message));
  }, []);

  const handleDispatchComplete = useCallback(
    (pr: PRStatus) => {
      if (sourceSelectionRefusal) {
        toast.warn('Source selection needs attention', sourceSelectionRefusal);
        return;
      }
      if (!client) {
        toast.warn('Not connected', 'Connect to the gateway before dispatching PR completion.');
        return;
      }
      showConfirm('Start PR completion?', `Dispatch pr-complete for ${pr.repo}#${pr.pr}?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Start',
          style: 'default',
          onPress: () => {
            const key = `${pr.repo}#${pr.pr}`;
            setDispatchingKey(key);
            client
              .request<RunCreateResult>(Methods.RUN_CREATE, {
                ...(sourceSelections.length ? { sourceSelections } : {}),
                flowType: 'pr-complete',
                project: pr.project,
                ticketOrPr: `${pr.repo}#${pr.pr}`,
                prNumber: pr.pr,
                mode: 'autonomous',
              })
              .then((result) => {
                router.push({
                  pathname: '/workspace/run/[runId]/evidence',
                  params: {
                    runId: result.run.id,
                    recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  },
                });
              })
              .catch((err: Error) => {
                toast.error('Dispatch failed', err.message);
              })
              .finally(() => setDispatchingKey(null));
          },
        },
      ]);
    },
    [client, router, sourceSelections, sourceSelectionRefusal],
  );

  const listRef = useRef<FlashListRef<PRDashboardRow>>(null);
  const {
    scrollY,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    reset,
  } = useCollapsibleHeaderScroll();
  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);
  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const handlePRCardAction = useCallback(
    (action: PRCardAction, pr: PRStatus) => {
      switch (action) {
        case 'github':
          void handleOpenGithub(pr);
          return;
        case 'dispatchComplete':
          void handleDispatchComplete(pr);
          return;
        case 'family':
          if (!pr.familyId) return;
          router.push({
            pathname: '/family/[familyId]',
            params: {
              familyId: pr.familyId,
              project: pr.project,
              ...familySectionRouteContextParams('focus', prWorkspaceRouteContext.decisionKind),
              ...(pr.latestRunId ? { runId: pr.latestRunId } : {}),
              section: 'focus',
            },
          });
          return;
        case 'latestRun':
          if (!pr.latestRunId) return;
          router.push({
            pathname: '/workspace/run/[runId]/evidence',
            params: {
              runId: pr.latestRunId,
              ...prWorkspaceRouteContext,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            },
          });
          return;
        case 'slot':
          if (!pr.slot) return;
          router.push({
            pathname: '/workspace/slot/[slotId]/slot',
            params: {
              slotId: pr.slot,
              ...prWorkspaceRouteContext,
              ...(pr.latestRunId ? { runId: pr.latestRunId } : {}),
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            },
          });
          return;
        case 'artifacts':
          if (!pr.latestRunId) return;
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: pr.latestRunId,
              ...prWorkspaceRouteContext,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              filter: artifactFilterParamForWorkspaceNav('review'),
            },
          });
          return;
        case 'compare':
          if (!pr.latestRunId) return;
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: pr.latestRunId,
              ...prWorkspaceRouteContext,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              filter: artifactFilterParamForWorkspaceNav('compare'),
            },
          });
          return;
        case 'recipe':
          if (!pr.latestRunId) return;
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: pr.latestRunId,
              ...prWorkspaceRouteContext,
              recipeRun: CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
              filter: artifactFilterParamForWorkspaceNav('recipe'),
            },
          });
          return;
        case 'diff':
          if (!pr.latestRunId) {
            if (!pr.slot) return;
            router.push({
              pathname: '/workspace/slot/[slotId]/diff',
              params: { slotId: pr.slot, ...diffRouteContext },
            });
            return;
          }
          router.push({
            pathname: '/workspace/run/[runId]/diff',
            params: {
              runId: pr.latestRunId,
              ...diffRouteContext,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            },
          });
          return;
        case 'terminal':
          if (!pr.slot) return;
          router.push({
            pathname: '/workspace/slot/[slotId]/terminal',
            params: {
              slotId: pr.slot,
              ...prWorkspaceRouteContext,
              details: '1',
              ...(pr.latestRunId ? { runId: pr.latestRunId } : {}),
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            },
          });
          return;
      }
    },
    [diffRouteContext, handleDispatchComplete, handleOpenGithub, prWorkspaceRouteContext, router],
  );

  const renderPRRow = useCallback(
    ({ item }: { item: PRDashboardRow }) =>
      item.kind === 'group' ? (
        <View style={styles.groupHeader}>
          <Text style={styles.groupHeaderText}>{item.group.label}</Text>
          <Text style={styles.groupHeaderCount}>{item.count}</Text>
        </View>
      ) : (
        <PRCard
          pr={item.pr}
          dispatching={dispatchingKey === `${item.pr.repo}#${item.pr.pr}`}
          onAction={handlePRCardAction}
        />
      ),
    [dispatchingKey, handlePRCardAction],
  );

  const listContentContainerStyle = useMemo(
    () => [styles.listContent, { paddingBottom: styles.listContent.paddingBottom + insets.bottom }],
    [insets.bottom],
  );

  const header = useMemo(
    () => (
      <PRDashboardHeader
        scrollY={scrollY}
        sourceSelections={sourceSelections}
        onSelectionsChange={setSourceSelections}
        onSelectionStateChange={setSourceSelectionRefusal}
        checkGitHub={checkGitHub}
        refreshing={refreshing}
        status={status}
        observation={observation}
        focused={focused}
        retryRead={retryRead}
        onOpenAutomation={() => router.push('/pr-automation')}
        counts={counts}
        scope={scope}
        onShowAllOwned={() => {
          setFilter('all');
          clearGlobalFilters();
        }}
        onEditScope={() => router.push('/filters')}
        focusedPRNumber={focusedPRNumber}
        focusedPR={focusedPR}
        focusHiddenByFilters={focusHiddenByFilters}
        loading={loading}
        filter={filter}
        setFilter={setFilter}
        sortMode={sortMode}
        setSortMode={setSortMode}
        commandError={commandError}
      />
    ),
    [
      checkGitHub,
      clearGlobalFilters,
      commandError,
      counts,
      filter,
      focusHiddenByFilters,
      focused,
      focusedPR,
      focusedPRNumber,
      loading,
      observation,
      refreshing,
      retryRead,
      router,
      scope,
      scrollY,
      setFilter,
      setSortMode,
      sortMode,
      sourceSelections,
      status,
    ],
  );

  // The empty state replaces the list, so nothing could scroll a collapsed title back.
  const showEmpty = visibleRows.length === 0 && !loading;
  useEffect(() => {
    if (showEmpty) reset();
  }, [reset, showEmpty]);

  return (
    <View testID="companion-screen-prs" collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Pull Requests"
        scrollY={scrollY}
        rightSlot={<HeaderFilterButton />}
        onPressTitle={scrollToTop}
      />
      {showEmpty ? (
        <View style={[styles.emptyContainer, { paddingBottom: insets.bottom }]}>
          {header}
          <Text style={baseStyles.textSecondary}>
            {!heldConnected
              ? 'Connect to gateway.'
              : observation.error
                ? 'Retry the failed PR read, or check GitHub explicitly.'
                : 'No PRs match this filter.'}
          </Text>
        </View>
      ) : (
        <>
          <AnimatedPRList
            ref={listRef}
            data={visibleRows}
            keyExtractor={prDashboardRowKey}
            onScroll={scrollHandler}
            onContentSizeChange={onContentSizeChange}
            onLayout={onLayout}
            scrollEventThrottle={16}
            ListHeaderComponent={header}
            renderItem={renderPRRow}
            contentContainerStyle={listContentContainerStyle}
            ListFooterComponent={PR_LIST_FOOTER}
          />
          <ScrollJumpControls
            scrollY={scrollY}
            contentHeight={contentHeight}
            viewportHeight={viewportHeight}
            onScrollToTop={scrollToTop}
            onScrollToBottom={scrollToBottom}
            hasTabBar
          />
        </>
      )}
    </View>
  );
}

function prDashboardRowKey(row: PRDashboardRow): string {
  return row.kind === 'group' ? `group-${row.group.id}` : `${row.pr.repo}/${row.pr.pr}`;
}

function PRScopeBanner({
  scope,
  onShowAllOwned,
  onEditScope,
}: {
  scope: { hiddenByScope: number; reviewOnly: number };
  onShowAllOwned: () => void;
  onEditScope: () => void;
}) {
  if (scope.hiddenByScope <= 0 && scope.reviewOnly <= 0) return null;
  return (
    <View style={styles.scopeCard}>
      <Text style={styles.scopeTitle}>PR scope</Text>
      <Text style={styles.scopeMeta} numberOfLines={3}>
        {scope.hiddenByScope > 0
          ? `${scope.hiddenByScope} owned PR${scope.hiddenByScope === 1 ? ' is' : 's are'} outside the active project/machine scope. `
          : ''}
        {scope.reviewOnly > 0
          ? `${scope.reviewOnly} gateway PR${scope.reviewOnly === 1 ? ' is' : 's are'} review-only and hidden from the owned PR board.`
          : ''}
      </Text>
      {scope.hiddenByScope > 0 ? (
        <View style={styles.scopeActions}>
          <Pressable
            style={[styles.actionButton, styles.scopeActionButton]}
            onPress={onShowAllOwned}
          >
            <Text style={styles.actionText}>Show all owned</Text>
          </Pressable>
          <Pressable style={[styles.actionButton, styles.scopeActionButton]} onPress={onEditScope}>
            <Text style={styles.actionText}>Edit scope</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function PRFocusBanner({
  focusedPRNumber,
  focusedPR,
  focusHiddenByFilters,
  loading,
}: {
  focusedPRNumber: number | null;
  focusedPR: PRStatus | null;
  focusHiddenByFilters: boolean;
  loading: boolean;
}) {
  if (!focusedPRNumber) return null;
  return (
    <View style={styles.focusCard}>
      <Text style={styles.focusTitle}>
        {focusedPR
          ? `Focused PR ${focusedPR.repo}#${focusedPR.pr}`
          : `Focused PR #${focusedPRNumber}`}
      </Text>
      <Text style={styles.focusMeta} numberOfLines={2}>
        {focusedPR
          ? focusHiddenByFilters
            ? 'Shown above current project/machine filters because you opened it from a workspace.'
            : 'Opened from a run, slot, family, artifact, diff, or review workspace.'
          : loading
            ? 'Loading gateway PR cache…'
            : 'Not found in the current gateway PR observation. Check GitHub if this PR was just created.'}
      </Text>
    </View>
  );
}

interface PRDashboardHeaderProps {
  scrollY: SharedValue<number>;
  sourceSelections: SourceSelection[];
  onSelectionsChange: (selections: SourceSelection[]) => void;
  onSelectionStateChange: (refusal: string | undefined) => void;
  checkGitHub: () => Promise<void>;
  refreshing: boolean;
  status: string;
  observation: ResourceQueryState<PRListResult>;
  focused: boolean;
  retryRead: () => unknown;
  onOpenAutomation: () => void;
  counts: Record<PRFilter, number>;
  scope: { summary: string; hiddenByScope: number; reviewOnly: number };
  onShowAllOwned: () => void;
  onEditScope: () => void;
  focusedPRNumber: number | null;
  focusedPR: PRStatus | null;
  focusHiddenByFilters: boolean;
  loading: boolean;
  filter: PRFilter;
  setFilter: (next: PRFilter) => void;
  sortMode: PRDashboardSortMode;
  setSortMode: (next: PRDashboardSortMode) => void;
  commandError: string | null;
}

function PRFilterSortControls({
  filter,
  setFilter,
  counts,
  sortMode,
  setSortMode,
}: Pick<PRDashboardHeaderProps, 'filter' | 'setFilter' | 'counts' | 'sortMode' | 'setSortMode'>) {
  return (
    <>
      <View style={styles.filterRow}>
        {FILTERS.map((item) => {
          const active = filter === item.id;
          return (
            <Pressable
              key={item.id}
              style={[styles.filterChip, active && styles.filterChipActive]}
              onPress={() => setFilter(item.id)}
            >
              <Text style={[styles.filterText, active && styles.filterTextActive]}>
                {item.label} {counts[item.id]}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <View style={styles.sortRow}>
        <Text style={styles.sortLabel}>Sort</Text>
        <Pressable
          style={[styles.sortChip, sortMode === 'group' && styles.sortChipActive]}
          onPress={() => setSortMode('group')}
        >
          <Text style={[styles.sortText, sortMode === 'group' && styles.sortTextActive]}>
            By type
          </Text>
        </Pressable>
        <Pressable
          style={[styles.sortChip, sortMode === 'date' && styles.sortChipActive]}
          onPress={() => setSortMode('date')}
        >
          <Text style={[styles.sortText, sortMode === 'date' && styles.sortTextActive]}>
            By date
          </Text>
        </Pressable>
      </View>
    </>
  );
}

function PRDashboardHeader(props: PRDashboardHeaderProps) {
  return (
    <View style={styles.headerContent}>
      <CollapsibleLargeTitle
        title="Pull Requests"
        scrollY={props.scrollY}
        style={styles.largeTitle}
        rightSlot={
          <Pressable
            style={[styles.actionButton, styles.headerRefreshButton]}
            onPress={() => void props.checkGitHub()}
            disabled={props.refreshing || props.status !== 'connected'}
          >
            <Text style={styles.actionText}>
              {props.refreshing ? 'Checking GitHub…' : 'Check GitHub'}
            </Text>
          </Pressable>
        }
      />
      <SourceStatusSection
        context={{ actions: [], selections: props.sourceSelections }}
        onSelectionsChange={props.onSelectionsChange}
        onSelectionStateChange={props.onSelectionStateChange}
      />
      {props.observation.data ? (
        <PRFreshnessLabel
          observedAt={props.observation.sourceObservation?.observedAt}
          focused={props.focused}
        />
      ) : null}
      <ResourceReadStatus
        observation={props.observation}
        label="PRs"
        onRetry={() => void props.retryRead()}
        retryDisabled={props.status !== 'connected'}
      />
      <View style={styles.summaryRow}>
        <Pressable
          accessibilityRole="button"
          testID="companion-pr-automation-open"
          style={styles.actionButton}
          onPress={props.onOpenAutomation}
        >
          <Text style={styles.actionText}>Monitoring and review queue</Text>
        </Pressable>
        <SummaryPill label="Attention" value={props.counts.attention} color={colors.statusFail} />
        <SummaryPill label="Active" value={props.counts.active} color={colors.accent} />
        <SummaryPill label="Ready" value={props.counts.ready} color={colors.statusOk} />
      </View>
      <Text style={styles.scopeText} numberOfLines={2}>
        {props.scope.summary}
      </Text>
      <PRScopeBanner
        scope={props.scope}
        onShowAllOwned={props.onShowAllOwned}
        onEditScope={props.onEditScope}
      />
      <PRFocusBanner
        focusedPRNumber={props.focusedPRNumber}
        focusedPR={props.focusedPR}
        focusHiddenByFilters={props.focusHiddenByFilters}
        loading={props.loading}
      />
      <PRFilterSortControls
        filter={props.filter}
        setFilter={props.setFilter}
        counts={props.counts}
        sortMode={props.sortMode}
        setSortMode={props.setSortMode}
      />
      {props.commandError ? <Text style={styles.errorText}>{props.commandError}</Text> : null}
    </View>
  );
}

function SummaryPill({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <View style={[styles.summaryPill, { borderColor: color + '66' }]}>
      <Text style={[styles.summaryValue, { color }]}>{value}</Text>
      <Text style={styles.summaryLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  emptyContainer: {
    flex: 1,
    gap: spacing.xl,
    justifyContent: 'flex-start',
    padding: spacing.lg,
  },
  listContent: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  headerContent: { gap: spacing.md, marginBottom: spacing.lg },
  largeTitle: { paddingBottom: 0 },
  summaryRow: { alignItems: 'stretch', flexDirection: 'row', gap: spacing.sm },
  summaryPill: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    padding: spacing.md,
  },
  summaryValue: { fontSize: fonts.sizeLg, fontWeight: '900' },
  summaryLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    marginTop: spacing.xs,
    textTransform: 'uppercase',
  },
  scopeText: { color: colors.textMuted, fontSize: fonts.sizeXs, lineHeight: 16 },
  scopeCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.md,
  },
  scopeTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  scopeMeta: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  scopeActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  scopeActionButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  focusCard: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '55',
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.md,
  },
  focusTitle: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  focusMeta: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  filterChip: {
    backgroundColor: colors.bgInput,
    borderColor: colors.bgCard,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  filterChipActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
  },
  filterText: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '900' },
  filterTextActive: { color: colors.accent },
  sortRow: { alignItems: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  sortLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  sortChip: {
    backgroundColor: colors.bgInput,
    borderColor: colors.bgCard,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  sortChipActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
  },
  sortText: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '900' },
  sortTextActive: { color: colors.accent },
  errorText: { color: colors.statusFail, fontSize: fonts.sizeSm },
  groupHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.sm,
    marginTop: spacing.sm,
  },
  groupHeaderText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  groupHeaderCount: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  actionButton: {
    backgroundColor: colors.bgInput,
    borderColor: colors.bgInput,
    borderRadius: radii.md,
    borderWidth: 1,
    minWidth: 104,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  actionText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '900' },
  headerRefreshButton: {
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 86,
    paddingVertical: spacing.xs,
  },
});

const PR_LIST_FOOTER = (
  <View
    testID="companion-screen-prs-end"
    accessible
    collapsable={false}
    accessibilityLabel="End of Pull requests"
    style={styles.captureEndMarker}
  />
);
