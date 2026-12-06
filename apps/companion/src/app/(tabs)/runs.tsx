import { Ionicons } from '@expo/vector-icons';
import type { FlashListRef, ListRenderItemInfo } from '@shopify/flash-list';
import { useIsFocused, useRouter } from 'expo-router';
import React, {
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Alert,
  type GestureResponderEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from 'react-native-gesture-handler/ReanimatedSwipeable';
import Animated, {
  Extrapolation,
  interpolate,
  type SharedValue,
  useAnimatedStyle,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';

import {
  deriveRunLifecycleView,
  evalRunBadge,
  extractRunArtifactManifest,
  groupRunsByFamily,
  isEvalRun,
  isTerminalRunStatus,
  normalizeRunTags,
  productFamiliesFirst,
  type RunFamilyGroup,
  runListEvidenceSummary,
  type RunListRow,
  selectRecentRunFamilyGroups,
  selectRunList,
  slotMachineMap,
  viewChoiceField,
} from '@farmslot/protocol';
import { canActOn } from '@farmslot/protocol/client-cache';
import { FLOW_COLORS, FLOW_LABELS, projectColor, RUNNER_COLORS } from '@farmslot/theme';

import { BeforeAfterPreview } from '../../components/BeforeAfterPreview';
import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
  useCollapsibleHeaderScroll,
} from '../../components/CollapsibleHeader';
import { FilterEmptyState } from '../../components/FilterEmptyState';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { InlineSearchInput } from '../../components/InlineSearchInput';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { RunLinkedTickets } from '../../components/RunLinkedTickets';
import {
  RunElapsedTime,
  RunPipelineLiveContext,
  RunPipelineMini,
} from '../../components/RunPipeline';
import { RunTitle } from '../../components/RunTitle';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { LivePulseDot } from '../../components/ui/LivePulseDot';
import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { useViewChoice, withViewState } from '../../components/view-state';
import { WatchlistQuickRail } from '../../components/WatchlistQuickRail';
import { useSharedViewSelection } from '../../features/quick-actions/QuickActionsProvider';
import { resolveRunCardHref } from '../../features/slot-workspace/unified-slot-hud-model';
import { useShownMarker } from '../../hooks/useShownMarker';
import {
  type ArtifactHttpHeaders,
  artifactUrlForEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
} from '../../lib/artifact-url';
import { currentFarmConnection } from '../../lib/connection-authority';
import { triggerImpactLight, triggerSelectionHaptic } from '../../lib/haptics';
import { filterRunsByQuery } from '../../lib/list-search-filter';
import {
  archiveCompanionRun,
  canArchiveCompanionRun,
  runArchiveConfirmationCopy,
} from '../../lib/run-archive';
import { openNativeRunHistory, retryNativeRuns } from '../../lib/run-collections';
import {
  type RunEvidenceSignal,
  runEvidenceSignalRouteTarget,
  summarizeRunEvidenceSignals,
} from '../../lib/run-evidence-signals';
import { selectCompanionRunList } from '../../lib/run-list-selection';
import { companionRunStatusColor, companionRunStatusLabel } from '../../lib/run-status-display';
import { baseStyles, colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';
import {
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
} from '../../lib/workspace-decisions';
import {
  artifactFilterParamForWorkspaceNav,
  familySectionRouteContextParams,
  targetWorkspaceRouteContextParams,
} from '../../lib/workspace-navigation';
import { useConnectionStore } from '../../store/connection';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useRunFilterStore } from '../../store/run-filters';
import { useRunStore } from '../../store/runs';
import { useWatchlistStore } from '../../store/watchlist';
import {
  isRunInWatchlist,
  type ResolvedWatchlistItem,
  resolveWatchlistItems,
  type WatchlistDestinationHref,
  type WatchlistItem,
} from '../../store/watchlist-model';

const EMPTY_RESOLVED_WATCHLIST: ResolvedWatchlistItem[] = [];

const DIFF_ROUTE_CONTEXT = targetWorkspaceRouteContextParams('diff');
const RUNS_TAB_FIELD = viewChoiceField<'active' | 'all'>('runsTab', 'active', ['active', 'all']);
const RUNS_SCOPE_OPTIONS: readonly SegmentedControlOption<'active' | 'all'>[] = [
  { value: 'active', label: 'Active' },
  { value: 'all', label: 'History' },
];

function ProjectBadge({ project }: { project: string }) {
  const color = projectColor(project);
  return (
    <Text
      style={[
        styles.projectBadge,
        { backgroundColor: color + '22', borderColor: color + '88', color },
      ]}
    >
      {project}
    </Text>
  );
}

function relativeTime(dateStr: string | null | undefined): string {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

type RunsListRow =
  | { kind: 'family'; group: RunFamilyGroup; familyIndex: number; familyCount: number }
  | {
      kind: 'run';
      run: RunListRow;
      familyRunIndex: number;
      familyRunCount: number;
      isFamilyRoot: boolean;
      isLastFamilyRun: boolean;
    };

const AnimatedRunsList = createAnimatedFlashList<RunsListRow>();

function SwipeArchiveAction({
  progress,
  archiving,
  ticketOrPr,
  onPress,
}: {
  progress: SharedValue<number>;
  archiving: boolean;
  ticketOrPr: string;
  onPress: () => void;
}) {
  const animatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 0.35, 1], [0.25, 0.85, 1], Extrapolation.CLAMP),
    transform: [{ scale: interpolate(progress.value, [0, 1], [0.9, 1], Extrapolation.CLAMP) }],
  }));

  return (
    <Animated.View style={[styles.swipeArchiveWrap, animatedStyle]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Archive run ${ticketOrPr}`}
        accessibilityState={{ disabled: archiving }}
        disabled={archiving}
        style={[styles.swipeArchiveButton, archiving && styles.runCardArchiveButtonDisabled]}
        onPress={onPress}
      >
        <Ionicons name="trash-outline" size={18} color="#ffffff" />
        <Text style={styles.swipeArchiveText}>{archiving ? 'Archiving…' : 'Archive'}</Text>
      </Pressable>
    </Animated.View>
  );
}

// Rows re-render only when their run changes, not on every list or store update.
const RunCard = React.memo(function RunCard({
  run,
  familyRunIndex,
  familyRunCount,
  isFamilyRoot,
  isLastFamilyRun,
  gatewayUrl,
  artifactAuthHeaders,
  canArchive,
  archiving,
  watched,
  onToggleWatch,
  onArchive,
}: {
  run: RunListRow;
  familyRunIndex: number;
  familyRunCount: number;
  isFamilyRoot: boolean;
  isLastFamilyRun: boolean;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  canArchive: boolean;
  archiving: boolean;
  watched: boolean;
  onToggleWatch: (run: RunListRow, event: GestureResponderEvent) => void;
  onArchive: (run: RunListRow) => void;
}) {
  const router = useRouter();
  const liveFocused = useContext(RunPipelineLiveContext);
  const swipeableRef = useRef<SwipeableMethods>(null);
  const statusColor = companionRunStatusColor(run);
  const statusLabel = companionRunStatusLabel(run);
  const isWorkingRun = deriveRunLifecycleView(run).tone === 'running';
  const showWatchButton = !isTerminalRunStatus(run.status) || watched;
  const visualPairSummary = useMemo(
    () =>
      groupVisualArtifactPairs(extractRunArtifactManifest(run), (artifact) =>
        artifactUrlForEntry(gatewayUrl, run.id, artifact),
      ),
    [gatewayUrl, run],
  );
  const tags = useMemo(() => normalizeRunTags(run.tags), [run.tags]);
  const evalBadge = evalRunBadge(run);
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  const isSingletonFamily = familyRunCount === 1;
  const runPositionLabel =
    familyRunCount === 1
      ? 'Only run'
      : isFamilyRoot
        ? 'Root run'
        : `Child run ${familyRunIndex + 1}/${familyRunCount}`;

  useEffect(() => {
    swipeableRef.current?.reset();
  }, [run.id]);

  const handleSwipeOpen = useCallback(() => {
    triggerImpactLight();
  }, []);

  const renderRightActions = useCallback(
    (
      progress: SharedValue<number>,
      _translation: SharedValue<number>,
      methods: SwipeableMethods,
    ) => (
      <SwipeArchiveAction
        progress={progress}
        archiving={archiving}
        ticketOrPr={run.ticketOrPr}
        onPress={() => {
          triggerImpactLight();
          methods.close();
          onArchive(run);
        }}
      />
    ),
    [archiving, onArchive, run],
  );

  const cardPressable = (
    <Pressable
      testID={`companion-run-${run.id}`}
      accessibilityRole="button"
      accessibilityLabel={`Open run ${run.id}`}
      style={[
        styles.runCard,
        isFamilyRoot && styles.rootRunCard,
        isEvalRun(run) && styles.evalRunCard,
      ]}
      onPress={() => router.push(resolveRunCardHref(run))}
    >
      <View style={styles.row}>
        <View style={styles.runBadgeRow}>
          <ProjectBadge project={run.project} />
          {!isSingletonFamily ? (
            <View style={styles.familyRunPositionBadge}>
              <Text style={styles.familyRunPositionText}>{runPositionLabel}</Text>
            </View>
          ) : null}
          <View
            style={[
              styles.flowBadge,
              {
                backgroundColor: (FLOW_COLORS[run.flowType] ?? colors.textMuted) + '30',
              },
            ]}
          >
            <Text
              style={[styles.badgeText, { color: FLOW_COLORS[run.flowType] ?? colors.textMuted }]}
            >
              {FLOW_LABELS[run.flowType] ?? run.flowType}
            </Text>
          </View>
          {evalBadge ? (
            <View
              testID={`companion-run-eval-${run.id}`}
              accessibilityLabel={evalBadge.title}
              style={styles.evalBadge}
            >
              <Text style={[styles.badgeText, styles.evalBadgeText]}>{evalBadge.label}</Text>
            </View>
          ) : null}
          {run.metrics?.runner ? (
            <View
              style={[
                styles.flowBadge,
                {
                  backgroundColor: (RUNNER_COLORS[run.metrics.runner] ?? colors.textMuted) + '30',
                },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: RUNNER_COLORS[run.metrics.runner] ?? colors.textMuted },
                ]}
              >
                {run.metrics.runner}
              </Text>
            </View>
          ) : null}
        </View>
        <View style={styles.statusCluster}>
          {showWatchButton ? (
            <Pressable
              testID={`companion-run-watch-${run.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: watched }}
              accessibilityLabel={
                watched
                  ? `Unpin run ${run.ticketOrPr} from watchlist`
                  : `Pin run ${run.ticketOrPr} to watchlist`
              }
              hitSlop={8}
              style={[styles.runWatchButton, watched && styles.runWatchButtonActive]}
              onPress={(event) => onToggleWatch(run, event)}
            >
              <Text style={[styles.runWatchText, watched && styles.runWatchTextActive]}>
                {watched ? '★' : '☆'}
              </Text>
            </Pressable>
          ) : null}
          <View style={[styles.statusBadge, { backgroundColor: statusColor + '28' }]}>
            {isWorkingRun ? (
              <LivePulseDot color={statusColor} active={liveFocused} size={6} />
            ) : null}
            <Text style={[styles.badgeText, { color: statusColor }]}>{statusLabel}</Text>
          </View>
        </View>
      </View>
      <RunLinkedTickets key={run.id} run={run} compact />
      {run.summary ? <RunTitle style={styles.runSummary} title={run.summary} /> : null}
      {tags.length > 0 ? (
        <View style={styles.tagRow}>
          {tags.map((tag) => (
            <Text key={tag} style={styles.tagChip}>
              #{tag}
            </Text>
          ))}
        </View>
      ) : null}
      <View style={styles.metaRow}>
        {run.slotId && <Text style={baseStyles.textMuted}>{run.slotId}</Text>}
        <RunElapsedTime run={run} />
      </View>
      {(run.steps ?? []).length > 0 && <RunPipelineMini run={run} />}
      {primaryVisualPair ? (
        <View style={styles.runComparePreview}>
          <BeforeAfterPreview
            pair={primaryVisualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={(artifactPath) =>
              router.push({
                pathname: '/workspace/run/[runId]/files',
                params: {
                  runId: run.id,
                  recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  filter: artifactFilterParamForWorkspaceNav('compare'),
                  artifact: artifactPath,
                },
              })
            }
            eyebrow="Run evidence"
            title="Before → after"
            hint={`${visualPairSummary.pairs.length} pair${
              visualPairSummary.pairs.length === 1 ? '' : 's'
            }`}
            imageHeight={54}
          />
        </View>
      ) : null}
      <RunEvidenceSignals run={run} />
      {canArchive ? (
        <View style={styles.runCardActionRow}>
          <Pressable
            testID={`companion-run-archive-${run.id}`}
            accessibilityRole="button"
            accessibilityLabel={`Archive run ${run.ticketOrPr}`}
            accessibilityState={{ disabled: archiving }}
            disabled={archiving}
            style={[styles.runCardArchiveButton, archiving && styles.runCardArchiveButtonDisabled]}
            onPress={() => onArchive(run)}
          >
            <Text style={styles.runCardArchiveText}>{archiving ? 'Archiving…' : 'Archive'}</Text>
          </Pressable>
        </View>
      ) : null}
    </Pressable>
  );

  return (
    <View
      style={[
        styles.familyRunRow,
        isLastFamilyRun && styles.familyRunRowLast,
        isSingletonFamily && styles.singletonRunRow,
      ]}
    >
      {!isSingletonFamily ? (
        <View style={styles.familyRunRail}>
          <View style={[styles.familyRunDot, isFamilyRoot && styles.familyRunDotRoot]} />
          <View
            style={[
              styles.familyRunLine,
              familyRunIndex === familyRunCount - 1 && styles.familyRunLineLast,
            ]}
          />
        </View>
      ) : null}
      {canArchive ? (
        // RNGH v3 maps dragOffsetFromRight/Left to Pan activeOffsetX [-20, 20] so vertical drags don't grab swipe rows.
        <ReanimatedSwipeable
          ref={swipeableRef}
          containerStyle={styles.swipeableContainer}
          friction={2}
          dragOffsetFromLeft={20}
          dragOffsetFromRight={-20}
          rightThreshold={48}
          overshootRight={false}
          onSwipeableWillOpen={handleSwipeOpen}
          renderRightActions={renderRightActions}
        >
          {cardPressable}
        </ReanimatedSwipeable>
      ) : (
        cardPressable
      )}
    </View>
  );
});

function RunEvidenceSignals({ run, compact = false }: { run: RunListRow; compact?: boolean }) {
  const router = useRouter();
  const signals = useMemo(() => summarizeRunEvidenceSignals(run), [run]);
  if (signals.length === 0) return null;

  const openSignal = (signal: RunEvidenceSignal) => {
    const target = runEvidenceSignalRouteTarget(signal);
    router.push({
      pathname: '/family/[familyId]',
      params: {
        familyId: run.familyId,
        project: run.project,
        runId: run.id,
        ...familySectionRouteContextParams(target.section),
        ...target,
      },
    });
  };

  return (
    <View style={[styles.evidenceSignalRow, compact && styles.evidenceSignalRowCompact]}>
      <Text style={styles.evidenceSignalEyebrow}>Review signals</Text>
      {signals.map((signal) => (
        <Pressable
          key={signal.kind}
          accessibilityLabel={signal.title}
          style={[
            styles.evidenceSignalChip,
            signal.kind === 'video' ? styles.videoSignalChip : styles.compareSignalChip,
          ]}
          onPress={() => openSignal(signal)}
        >
          <Text
            style={[
              styles.evidenceSignalText,
              signal.kind === 'video' ? styles.videoSignalText : styles.compareSignalText,
            ]}
          >
            {signal.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

const FamilyHeader = React.memo(function FamilyHeader({
  group,
  familyIndex,
  familyCount,
}: {
  group: RunFamilyGroup;
  familyIndex: number;
  familyCount: number;
}) {
  const router = useRouter();
  const latestRunId = group.representativeRun.id;
  const retrospectiveTone = group.pendingRetrospectiveCount ? colors.statusWarn : colors.statusOk;
  const retrospectiveLabel = familyRetrospectiveLabel(group);
  return (
    <View style={[styles.familySectionHeader, familyIndex > 0 && styles.familySectionHeaderGap]}>
      <View style={styles.familyAccentStrip} />
      <View style={styles.familyHeaderTop}>
        <View style={styles.familyTitleBlock}>
          <View style={styles.familyEyebrowRow}>
            <ProjectBadge project={group.project} />
            <Text style={styles.familyEyebrow}>
              Family {familyIndex + 1}/{familyCount}
            </Text>
            <Text style={styles.familyRunCountPill}>
              {group.runs.length} run{group.runs.length === 1 ? '' : 's'}
            </Text>
            {retrospectiveLabel ? (
              <Text
                style={[
                  styles.familyRetrospectivePill,
                  {
                    backgroundColor: retrospectiveTone + '22',
                    borderColor: retrospectiveTone + '66',
                    color: retrospectiveTone,
                  },
                ]}
              >
                {retrospectiveLabel}
              </Text>
            ) : null}
            <Text style={styles.familyIdPill}>family:{shortId(group.familyId)}</Text>
          </View>
          <Text style={styles.familyTitle}>{group.familyRootTicketOrPr}</Text>
          <Text style={styles.familyMeta} numberOfLines={1}>
            Runs below share this family
            {group.activeCount ? ` · ${group.activeCount} active` : ''}
            {group.comparisonCount ? ` · ${group.comparisonCount} comparison` : ''}
            {group.pendingRetrospectiveCount
              ? ` · ${group.pendingRetrospectiveCount} pending retro`
              : group.retrospectiveCount
                ? ` · ${group.retrospectiveCount} retro recorded`
                : ''}
            {group.variants.length ? ` · variants ${group.variants.join(', ')}` : ''}
            {group.latestCreatedAt ? ` · ${relativeTime(group.latestCreatedAt)}` : ''}
          </Text>
        </View>
        <View style={styles.familyHeaderActions}>
          <Pressable
            style={styles.familyOpenButton}
            accessibilityLabel={`Open family ${group.familyId}`}
            onPress={() =>
              router.push({
                pathname: '/family/[familyId]',
                params: {
                  familyId: group.familyId,
                  project: group.project,
                  runId: latestRunId,
                  ...familySectionRouteContextParams('focus'),
                  section: 'focus',
                },
              })
            }
          >
            <Text style={styles.familyOpenText}>Open family</Text>
          </Pressable>
        </View>
      </View>
      {group.familySummary ? <Text style={styles.familySummary}>{group.familySummary}</Text> : null}
    </View>
  );
});

function familyRetrospectiveLabel(group: RunFamilyGroup): string | null {
  if (group.pendingRetrospectiveCount > 0) {
    return `${group.pendingRetrospectiveCount} retro pending`;
  }
  if (group.retrospectiveCount > 0) {
    return `${group.retrospectiveCount} retro`;
  }
  return null;
}

function RunQuickAction({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable style={styles.quickActionButton} onPress={onPress}>
      <Text style={styles.quickActionText}>{label}</Text>
    </Pressable>
  );
}

function RecentFamilyShortcut({
  group,
  gatewayUrl,
  artifactAuthHeaders,
}: {
  group: RunFamilyGroup;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
}) {
  const router = useRouter();
  const run = group.representativeRun;
  const artifactManifest = extractRunArtifactManifest(run);
  const visualPairSummary = groupVisualArtifactPairs(artifactManifest, (artifact) =>
    artifactUrlForEntry(gatewayUrl, run.id, artifact),
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  // The gateway's summary names the diff file and counts the run's artifacts; a row cached
  // before slim rows computes both.
  const evidence = runListEvidenceSummary(run);
  const diffArtifactPath = evidence.diffArtifactPath ?? null;
  const canOpenDiff = Boolean(diffArtifactPath || run.slotId);
  const readyDecision = selectReadyWorkspaceDecision(run);
  const reviewGateDecision = selectReviewGateWorkspaceDecision(run);
  const retroDecision = selectRetrospectiveWorkspaceDecision(run);

  return (
    <View style={styles.recentFamilyCard}>
      <View style={styles.recentFamilyHeader}>
        <View style={styles.recentFamilyTitleBlock}>
          <Text style={styles.familyEyebrow}>
            {group.runs.length} run{group.runs.length === 1 ? '' : 's'} ·{' '}
            {relativeTime(group.latestCreatedAt)}
          </Text>
          <Text style={styles.recentFamilyTitle} numberOfLines={2}>
            {group.familyRootTicketOrPr}
          </Text>
        </View>
        <Pressable
          style={styles.familyOpenButton}
          onPress={() =>
            router.push({
              pathname: '/family/[familyId]',
              params: {
                familyId: group.familyId,
                project: run.project,
                runId: run.id,
                ...familySectionRouteContextParams('focus'),
                section: 'focus',
              },
            })
          }
        >
          <Text style={styles.familyOpenText}>Family</Text>
        </Pressable>
      </View>
      {group.familySummary ? (
        <Text style={styles.familySummary} numberOfLines={2}>
          {group.familySummary}
        </Text>
      ) : null}
      {primaryVisualPair ? (
        <View style={styles.runComparePreview}>
          <BeforeAfterPreview
            pair={primaryVisualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={(artifactPath) =>
              router.push({
                pathname: '/workspace/run/[runId]/files',
                params: {
                  runId: run.id,
                  recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  filter: artifactFilterParamForWorkspaceNav('compare'),
                  artifact: artifactPath,
                },
              })
            }
            eyebrow="Recent evidence"
            title="Before → after"
            hint={`${visualPairSummary.pairs.length} pair${
              visualPairSummary.pairs.length === 1 ? '' : 's'
            }`}
            imageHeight={54}
          />
        </View>
      ) : null}
      <RunEvidenceSignals run={run} compact />
      <View style={styles.quickActionRow}>
        {run.slotId ? (
          <>
            <RunQuickAction
              label="Slot"
              onPress={() =>
                router.push({
                  pathname: '/workspace/slot/[slotId]/slot',
                  params: {
                    slotId: run.slotId!,
                    runId: run.id,
                    recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  },
                })
              }
            />
            <RunQuickAction
              label="Terminal"
              onPress={() =>
                router.push({
                  pathname: '/workspace/slot/[slotId]/terminal',
                  params: {
                    slotId: run.slotId!,
                    runId: run.id,
                    details: '1',
                    recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  },
                })
              }
            />
          </>
        ) : null}
        <RunQuickAction
          label={evidence.artifactCount ? `Evidence ${evidence.artifactCount}` : 'Evidence files'}
          onPress={() =>
            router.push({
              pathname: '/workspace/run/[runId]/files',
              params: {
                runId: run.id,
                recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                filter: artifactFilterParamForWorkspaceNav('review'),
              },
            })
          }
        />
        <RunQuickAction
          label="Recipe files"
          onPress={() =>
            router.push({
              pathname: '/workspace/run/[runId]/files',
              params: {
                runId: run.id,
                recipeRun: CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
                filter: artifactFilterParamForWorkspaceNav('recipe'),
              },
            })
          }
        />
        {canOpenDiff ? (
          <RunQuickAction
            label="Diff view"
            onPress={() =>
              router.push({
                pathname: '/workspace/run/[runId]/diff',
                params: {
                  runId: run.id,
                  ...DIFF_ROUTE_CONTEXT,
                  recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  ...(diffArtifactPath ? { path: diffArtifactPath } : {}),
                },
              })
            }
          />
        ) : null}
        {readyDecision ? (
          <RunQuickAction
            label="Ready"
            onPress={() =>
              router.push({
                pathname: '/decision/[id]',
                params: { id: readyDecision.id, runId: run.id },
              })
            }
          />
        ) : null}
        {reviewGateDecision ? (
          <RunQuickAction
            label="Review"
            onPress={() =>
              router.push({
                pathname: '/decision/[id]',
                params: { id: reviewGateDecision.id, runId: run.id },
              })
            }
          />
        ) : null}
        {retroDecision ? (
          <RunQuickAction
            label="Retro"
            onPress={() =>
              router.push({
                pathname: '/decision/[id]',
                params: { id: retroDecision.id, runId: run.id },
              })
            }
          />
        ) : null}
      </View>
    </View>
  );
}

function NoActiveRunsWorkspace({
  recentFamilies,
  onShowCompleted,
  bottomInset,
  gatewayUrl,
  artifactAuthHeaders,
}: {
  recentFamilies: RunFamilyGroup[];
  onShowCompleted: () => void;
  bottomInset: number;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
}) {
  return (
    <ScrollView
      style={styles.emptyWorkspaceScroll}
      contentContainerStyle={[
        styles.emptyWorkspaceContent,
        { paddingBottom: styles.emptyWorkspaceContent.paddingBottom + bottomInset },
      ]}
    >
      <View style={styles.emptyWorkspaceHero}>
        <Text style={styles.emptyWorkspaceTitle}>No active runs</Text>
        <Text style={styles.emptyWorkspaceCopy}>
          Recent family workspaces are still available for review, artifacts, recipe evidence, and
          diffs.
        </Text>
        <Pressable style={styles.emptyActionButton} onPress={onShowCompleted}>
          <Text style={styles.emptyActionText}>Show completed runs</Text>
        </Pressable>
      </View>
      {recentFamilies.length > 0 ? (
        <View style={styles.recentFamiliesBlock}>
          <Text style={styles.recentFamiliesTitle}>Recent workspaces</Text>
          {recentFamilies.map((group) => (
            <RecentFamilyShortcut
              key={group.familyId}
              group={group}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
            />
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

/** Isolates fleet-slot watchlist subscriptions so slot churn never re-renders RunsScreen. */
const RunsWatchlistRail = React.memo(function RunsWatchlistRail({
  runs,
  watchlistItems,
  storageError,
  onPressItem,
  onRemoveItem,
  style,
}: {
  runs: readonly RunListRow[];
  watchlistItems: readonly WatchlistItem[];
  storageError: string | null;
  onPressItem: (href: WatchlistDestinationHref) => void;
  onRemoveItem: (id: string) => void;
  style: ViewStyle;
}) {
  const hasWatchlist = watchlistItems.length > 0;
  const fleetSlots = useFleetStore((s) => (hasWatchlist ? s.fleet?.slots : undefined));
  const resolvedWatchlist = useMemo(
    () =>
      hasWatchlist
        ? resolveWatchlistItems(watchlistItems, {
            runs,
            slots: fleetSlots,
          })
        : EMPTY_RESOLVED_WATCHLIST,
    [fleetSlots, hasWatchlist, runs, watchlistItems],
  );
  if (!hasWatchlist && !storageError) return null;
  return (
    <View style={style}>
      <WatchlistQuickRail
        items={resolvedWatchlist}
        storageError={storageError}
        onPressItem={onPressItem}
        onRemoveItem={onRemoveItem}
      />
    </View>
  );
});

/** The read status re-renders on every refresh; the list above it only when its rows change. */
function RunsReadStatus() {
  const observation = useRunStore((s) => s.observation);
  return <ResourceReadStatus observation={observation} label="runs" collapseWhenIdle />;
}

function RunsScreen() {
  useShownMarker('companion-screen-review');
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const runs = useRunStore((s) => s.runs);
  const activeLoading = useRunStore((s) => s.activeLoading);
  const hasRunData = useRunStore((s) => Boolean(s.observation.data));
  const historyLoading = useRunStore((s) => s.historyLoading);
  const client = useConnectionStore((s) => s.client);
  const status = useConnectionStore((s) => s.status);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const lastSyncError = useConnectionStore((s) => s.lastSyncError);
  const [archivingRunId, setArchivingRunId] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const connected = status === 'connected';
  const runsCanAct = useRunStore((s) => canActOn(s.observation, connected));
  const runsActionable = runsCanAct && Boolean(client);
  const syncRunHistory = openNativeRunHistory;
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const artifactAuthHeaders = useConnectionStore((s) => s.activeProfileHttpAuthHeaders);
  const filters = useFilterStore((s) => s.filters);
  const clearFilters = useFilterStore((s) => s.clearAll);
  // Slot status changes many times a minute; the list only needs which machine holds each slot.
  const slotMachines = useFleetStore(useShallow((s) => slotMachineMap(s.fleet?.slots ?? [])));
  const watchlistItems = useWatchlistStore((s) => s.items);
  const watchlistStorageError = useWatchlistStore((s) => s.storageError);
  const toggleRunWatch = useWatchlistStore((s) => s.toggleRunWatch);
  const removeWatchItem = useWatchlistStore((s) => s.removeItem);
  const runFilters = useRunFilterStore((s) => s.filters);
  const runFilterCount = useRunFilterStore((s) => s.activeCount)();
  const initRunFilters = useRunFilterStore((s) => s.init);
  const [runsTab, setRunsTab] = useViewChoice(RUNS_TAB_FIELD);
  const showAllRuns = runsTab === 'all';
  useSharedViewSelection({
    pathname: '/runs',
    params: {},
    runsTab: showAllRuns ? 'all' : 'active',
  });
  const hasFilters = filters.projects.length > 0 || filters.machines.length > 0;

  useEffect(() => {
    void initRunFilters();
  }, [initRunFilters]);

  const openHistory = useCallback(() => {
    setRunsTab('all');
    void syncRunHistory();
  }, [setRunsTab, syncRunHistory]);

  useEffect(() => {
    if (status !== 'connected' || !showAllRuns || activeLoading) return;
    void syncRunHistory();
  }, [activeLoading, showAllRuns, status, syncRunHistory]);

  const handleChangeScope = useCallback(
    (next: 'active' | 'all') => {
      if (next === 'all') {
        openHistory();
        return;
      }
      setRunsTab('active');
    },
    [openHistory, setRunsTab],
  );

  const runsSyncMessage = historyLoading
    ? 'Downloading run history…'
    : activeLoading
      ? 'Downloading active runs…'
      : null;

  // Latch list inputs while blurred so background store churn skips filter/sort/group work;
  // reset on authorityEpoch changes so switching accounts while blurred never retains stale runs.
  const focusedInputsRef = useRef({
    epoch: authorityEpoch,
    runs,
    filters,
    runFilters,
    slotMachines,
    showAllRuns,
    deferredSearchQuery,
  });
  if (focused || focusedInputsRef.current.epoch !== authorityEpoch) {
    focusedInputsRef.current = {
      epoch: authorityEpoch,
      runs,
      filters,
      runFilters,
      slotMachines,
      showAllRuns,
      deferredSearchQuery,
    };
  }
  const {
    runs: listRuns,
    filters: listFilters,
    runFilters: listRunFilters,
    slotMachines: listSlotMachines,
    showAllRuns: listShowAllRuns,
    deferredSearchQuery: listSearchQuery,
  } = focusedInputsRef.current;

  const filteredRuns = useMemo(
    () =>
      selectRunList(listRuns, {
        scope: 'all',
        projects: listFilters.projects,
        machines: listFilters.machines,
        slotMachines: listSlotMachines,
      }),
    [listFilters, listRuns, listSlotMachines],
  );
  const activeRuns = useMemo(
    () => selectRunList(filteredRuns, { scope: 'active' }),
    [filteredRuns],
  );
  const scopedVisibleRuns = useMemo(
    () =>
      selectCompanionRunList(listRuns, {
        ...listRunFilters,
        scope: listShowAllRuns ? 'all' : 'active',
        projects: listFilters.projects,
        machines: listFilters.machines,
        slotMachines: listSlotMachines,
      }),
    [listFilters, listRunFilters, listRuns, listShowAllRuns, listSlotMachines],
  );
  const hasSearchQuery = listSearchQuery.trim().length > 0;
  const visibleRuns = useMemo(
    () => filterRunsByQuery(scopedVisibleRuns, listSearchQuery),
    [scopedVisibleRuns, listSearchQuery],
  );
  // Shortcuts follow the list: product families first, and no eval families under Hide evals.
  const recentFamilyShortcuts = useMemo(
    () =>
      selectRecentRunFamilyGroups(
        listRunFilters.lane === 'product'
          ? selectRunList(filteredRuns, { scope: 'all', lane: 'product' })
          : filteredRuns,
        3,
      ),
    [filteredRuns, listRunFilters.lane],
  );

  const runRows = useMemo<RunsListRow[]>(() => {
    const groups = productFamiliesFirst(groupRunsByFamily(visibleRuns));
    const hierarchicalGroups = groups.filter((group) => group.runs.length > 1);
    const familyIndexById = new Map(
      hierarchicalGroups.map((group, index) => [group.familyId, index]),
    );
    return groups.flatMap((group, familyIndex) => [
      ...(group.runs.length > 1
        ? [
            {
              kind: 'family' as const,
              group,
              familyIndex: familyIndexById.get(group.familyId) ?? familyIndex,
              familyCount: hierarchicalGroups.length,
            },
          ]
        : []),
      ...group.runs.map((run, index) => ({
        kind: 'run' as const,
        run,
        familyRunIndex: index,
        familyRunCount: group.runs.length,
        isFamilyRoot: run.id === group.familyId || run.parentRunId == null,
        isLastFamilyRun: index === group.runs.length - 1,
      })),
    ]);
  }, [visibleRuns]);
  const shownRows = runRows;

  const showScopeBar = status === 'connected' || hasRunData;
  const listRef = useRef<FlashListRef<RunsListRow>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(88);
  const {
    scrollY,
    subBarOffset,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    reset,
  } = useCollapsibleHeaderScroll({
    subBarHeight: showScopeBar && runRows.length > 0 ? measuredSubBarHeight : 0,
  });

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    reset();
  }, [filters, reset, runFilters, showAllRuns]);

  useEffect(() => {
    if (runRows.length === 0) reset();
  }, [reset, runRows.length]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const scopeSummary = useMemo(() => {
    const base = `${activeRuns.length} active package${activeRuns.length === 1 ? '' : 's'} · ${filteredRuns.length} total`;
    return `${base}${hasFilters ? ' · filtered' : ''}${runFilterCount > 0 || hasSearchQuery ? ` · ${visibleRuns.length} shown` : ''}`;
  }, [
    activeRuns.length,
    filteredRuns.length,
    hasFilters,
    hasSearchQuery,
    runFilterCount,
    visibleRuns.length,
  ]);

  const showWatchlistRail = watchlistItems.length > 0 || Boolean(watchlistStorageError);
  const watchlistExtraKey = useMemo(
    () => watchlistItems.map((item) => item.id).join(','),
    [watchlistItems],
  );

  const handleOpenWatchlistItem = useCallback(
    (href: WatchlistDestinationHref) => {
      router.push(href);
    },
    [router],
  );

  const handleToggleRunCardWatch = useCallback(
    (run: RunListRow, event: GestureResponderEvent) => {
      event.stopPropagation();
      triggerSelectionHaptic();
      toggleRunWatch({
        runId: run.id,
        slotId: run.slotId,
        title: run.ticketOrPr?.trim() || run.summary?.trim() || run.id,
        project: run.project,
      });
    },
    [toggleRunWatch],
  );

  const runScopeControls = (
    <View style={styles.scopeBarWrap}>
      <View style={styles.scopeBar}>
        <Text style={styles.scopeMeta} numberOfLines={1}>
          {scopeSummary}
        </Text>
        <View style={styles.scopeActions}>
          <Pressable
            style={[styles.scopeToggle, runFilterCount > 0 && styles.scopeToggleActive]}
            onPress={() => router.push('/run-filters')}
          >
            <Text
              style={[styles.scopeToggleText, runFilterCount > 0 && styles.scopeToggleTextActive]}
            >
              {runFilterCount > 0 ? `Refine (${runFilterCount})` : 'Refine'}
            </Text>
          </Pressable>
          <SegmentedControl
            size="sm"
            options={RUNS_SCOPE_OPTIONS}
            value={runsTab}
            onChange={handleChangeScope}
            style={styles.scopeSegment}
          />
        </View>
      </View>
      <InlineSearchInput
        testID="companion-runs-search"
        value={searchQuery}
        onChangeText={setSearchQuery}
        placeholder="Search runs, tickets, branches, slots…"
      />
    </View>
  );

  const isArchivingRef = useRef(false);

  const archiveRun = useCallback(
    async (run: RunListRow) => {
      if (!client || isArchivingRef.current) return;
      const isCurrent = currentFarmConnection(client);
      if (!isCurrent()) return;
      isArchivingRef.current = true;
      setArchivingRunId(run.id);
      setArchiveError(null);
      try {
        await archiveCompanionRun(client, run.id);
        if (!isCurrent()) return;
        void retryNativeRuns().catch(() => undefined);
      } catch (err) {
        if (isCurrent()) {
          setArchiveError(`Failed to archive ${run.ticketOrPr}: ${(err as Error).message}`);
        }
      } finally {
        isArchivingRef.current = false;
        if (isCurrent()) setArchivingRunId(null);
      }
    },
    [client],
  );

  const confirmArchiveRun = useCallback(
    (run: RunListRow) => {
      if (isArchivingRef.current) return;
      const copy = runArchiveConfirmationCopy(run);
      Alert.alert(copy.title, copy.message, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Archive',
          style: 'destructive',
          onPress: () => void archiveRun(run),
        },
      ]);
    },
    [archiveRun],
  );

  const listExtraData = `${archivingRunId ?? ''}|${watchlistExtraKey}`;

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<RunsListRow>) => {
      return item.kind === 'family' ? (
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
          watched={isRunInWatchlist(watchlistItems, item.run.id)}
          onToggleWatch={handleToggleRunCardWatch}
          onArchive={confirmArchiveRun}
        />
      );
    },
    [
      archivingRunId,
      artifactAuthHeaders,
      confirmArchiveRun,
      gatewayUrl,
      handleToggleRunCardWatch,
      runsActionable,
      watchlistItems,
    ],
  );

  const listHeader = useMemo(
    () => (
      <View>
        {showScopeBar ? <View style={{ height: measuredSubBarHeight }} /> : null}
        {showWatchlistRail ? (
          <RunsWatchlistRail
            runs={listRuns}
            watchlistItems={watchlistItems}
            storageError={watchlistStorageError}
            onPressItem={handleOpenWatchlistItem}
            onRemoveItem={removeWatchItem}
            style={styles.watchlistHeaderRail}
          />
        ) : null}
        <CollapsibleLargeTitle
          title={showAllRuns ? 'Review history' : 'Review'}
          subtitle={scopeSummary}
          scrollY={scrollY}
        />
      </View>
    ),
    [
      handleOpenWatchlistItem,
      listRuns,
      measuredSubBarHeight,
      removeWatchItem,
      scopeSummary,
      scrollY,
      showAllRuns,
      showScopeBar,
      showWatchlistRail,
      watchlistItems,
      watchlistStorageError,
    ],
  );

  return (
    <View testID="companion-screen-review" collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title={showAllRuns ? 'History' : 'Review'}
        scrollY={scrollY}
        alwaysShowTitle={runRows.length === 0}
        rightSlot={<HeaderFilterButton />}
        onPressTitle={runRows.length > 0 ? scrollToTop : undefined}
      />
      <RunsReadStatus />
      {archiveError ? (
        <View testID="companion-runs-archive-error" style={styles.archiveErrorBanner}>
          <Text style={styles.archiveErrorText}>{archiveError}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss archive error"
            onPress={() => setArchiveError(null)}
          >
            <Text style={styles.archiveErrorDismiss}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}
      <View style={styles.listViewport}>
        {showScopeBar ? (
          <CollapsibleSubBar
            subBarOffset={subBarOffset}
            maxHeight={measuredSubBarHeight}
            onMeasuredHeight={setMeasuredSubBarHeight}
            overlay={runRows.length > 0}
          >
            {runScopeControls}
          </CollapsibleSubBar>
        ) : null}
        {runRows.length === 0 && showWatchlistRail ? (
          <RunsWatchlistRail
            runs={listRuns}
            watchlistItems={watchlistItems}
            storageError={watchlistStorageError}
            onPressItem={handleOpenWatchlistItem}
            onRemoveItem={removeWatchItem}
            style={styles.watchlistEmptyRail}
          />
        ) : null}
        {runRows.length === 0 ? (
          status === 'connected' && runsSyncMessage ? (
            <View style={[styles.emptyContainer, { paddingBottom: insets.bottom }]}>
              <ActivityIndicator size="large" color={colors.accent} />
              <Text style={[baseStyles.textSecondary, styles.syncEmptyText]}>
                {runsSyncMessage}
              </Text>
            </View>
          ) : hasSearchQuery ? (
            <FilterEmptyState
              message="No runs match the current search."
              onClear={() => setSearchQuery('')}
              style={{ flex: 1, paddingBottom: insets.bottom }}
            />
          ) : status === 'connected' && hasFilters && (showAllRuns || filteredRuns.length === 0) ? (
            <FilterEmptyState
              message={
                showAllRuns
                  ? 'No runs match the active filters.'
                  : 'No active runs match the active filters.'
              }
              onClear={clearFilters}
              style={{ flex: 1, paddingBottom: insets.bottom }}
            />
          ) : status === 'connected' && !showAllRuns && filteredRuns.length > 0 ? (
            <NoActiveRunsWorkspace
              recentFamilies={recentFamilyShortcuts}
              onShowCompleted={openHistory}
              bottomInset={insets.bottom}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
            />
          ) : status === 'connected' && lastSyncError && !runsSyncMessage ? (
            <View style={[styles.emptyContainer, { paddingBottom: insets.bottom }]}>
              <Text style={baseStyles.textSecondary}>{lastSyncError}</Text>
            </View>
          ) : (
            <View style={[styles.emptyContainer, { paddingBottom: insets.bottom }]}>
              <Text style={baseStyles.textSecondary}>
                {status === 'connected' ? (showAllRuns ? 'No runs found' : 'No active runs') : ''}
              </Text>
            </View>
          )
        ) : (
          <RunPipelineLiveContext.Provider value={focused}>
            <AnimatedRunsList
              ref={listRef}
              data={shownRows}
              extraData={listExtraData}
              getItemType={(item) =>
                item.kind === 'family'
                  ? 'family'
                  : canArchiveCompanionRun(item.run, runsActionable)
                    ? 'run-swipeable'
                    : 'run'
              }
              keyExtractor={(item) =>
                item.kind === 'family' ? `family:${item.group.familyId}` : `run:${item.run.id}`
              }
              renderItem={renderRow}
              onScroll={scrollHandler}
              onContentSizeChange={onContentSizeChange}
              onLayout={onLayout}
              scrollEventThrottle={16}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              ListHeaderComponent={listHeader}
              contentContainerStyle={[
                styles.listContent,
                { paddingBottom: styles.listContent.paddingBottom + insets.bottom },
              ]}
              ListFooterComponent={
                <View
                  testID="companion-screen-review-end"
                  accessible
                  collapsable={false}
                  accessibilityLabel="End of Review queue"
                  style={styles.captureEndMarker}
                />
              }
            />
            <ScrollJumpControls
              scrollY={scrollY}
              contentHeight={contentHeight}
              viewportHeight={viewportHeight}
              onScrollToTop={scrollToTop}
              onScrollToBottom={scrollToBottom}
              hasTabBar
            />
          </RunPipelineLiveContext.Provider>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing.md },
  syncEmptyText: {
    marginTop: spacing.sm,
    textAlign: 'center',
  },
  emptyWorkspaceScroll: {
    flex: 1,
  },
  emptyWorkspaceContent: {
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  emptyWorkspaceHero: {
    alignItems: 'flex-start',
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCard,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  emptyWorkspaceTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '900',
  },
  emptyWorkspaceCopy: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 19,
  },
  emptyActionButton: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    marginTop: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  emptyActionText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  listViewport: { flex: 1, overflow: 'hidden' },
  listContent: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xxxl,
  },
  scopeBarWrap: {
    gap: spacing.sm,
    paddingBottom: spacing.sm + 2,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  watchlistHeaderRail: {
    paddingBottom: spacing.xs,
    paddingTop: spacing.sm,
  },
  watchlistEmptyRail: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  scopeBar: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  scopeMeta: {
    ...tabularNums,
    color: colors.textMuted,
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    minWidth: 0,
    textTransform: 'uppercase',
  },
  scopeActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  scopeSegment: {
    minWidth: 132,
  },
  scopeToggle: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  scopeToggleActive: {
    backgroundColor: colors.statusOk + '22',
    borderColor: colors.statusOk + '88',
  },
  scopeToggleText: {
    ...tabularNums,
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  scopeToggleTextActive: {
    color: colors.statusOk,
  },
  familySectionHeader: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.accent + '55',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    marginBottom: 0,
    overflow: 'hidden',
    padding: spacing.md,
    paddingLeft: spacing.xl,
  },
  familySectionHeaderGap: {
    marginTop: spacing.xl,
  },
  familyAccentStrip: {
    backgroundColor: colors.accent,
    bottom: 0,
    left: 0,
    position: 'absolute',
    top: 0,
    width: 4,
  },
  familyHeaderTop: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  familyTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  familyHeaderActions: {
    alignItems: 'flex-end',
    gap: spacing.xs,
  },
  familyEyebrowRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  familyEyebrow: {
    ...tabularNums,
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  familyRunCountPill: {
    ...tabularNums,
    backgroundColor: colors.accent + '22',
    borderRadius: 999,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    textTransform: 'uppercase',
  },
  familyRetrospectivePill: {
    borderRadius: 999,
    borderWidth: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    textTransform: 'uppercase',
  },
  familyIdPill: {
    backgroundColor: colors.bgInput,
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    textTransform: 'uppercase',
  },
  familyTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  familyMeta: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: spacing.xs,
    textTransform: 'uppercase',
  },
  familySummary: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 16,
  },
  familyOpenButton: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  familyOpenText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  recentFamiliesBlock: {
    gap: spacing.md,
    marginTop: spacing.lg,
  },
  recentFamiliesTitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  recentFamilyCard: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.md,
  },
  recentFamilyHeader: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  recentFamilyTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  recentFamilyTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '900',
    marginTop: spacing.xs,
  },
  familyRunRow: {
    backgroundColor: colors.accent + '08',
    borderColor: colors.accent + '22',
    borderTopWidth: 1,
    flexDirection: 'row',
    marginBottom: spacing.sm,
    paddingRight: spacing.sm,
  },
  singletonRunRow: {
    backgroundColor: 'transparent',
    borderTopWidth: 0,
    paddingLeft: spacing.sm,
  },
  familyRunRowLast: {
    borderBottomColor: colors.accent + '22',
    borderBottomLeftRadius: radii.lg,
    borderBottomRightRadius: radii.lg,
    borderBottomWidth: 1,
    marginBottom: spacing.xl,
  },
  familyRunRail: {
    alignItems: 'center',
    width: 24,
  },
  familyRunDot: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '88',
    borderRadius: 999,
    borderWidth: 2,
    height: 12,
    marginTop: spacing.xl,
    width: 12,
  },
  familyRunDotRoot: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  familyRunLine: {
    backgroundColor: colors.accent + '44',
    flex: 1,
    marginTop: spacing.xs,
    width: 2,
  },
  familyRunLineLast: {
    backgroundColor: 'transparent',
  },
  swipeableContainer: {
    flex: 1,
  },
  swipeArchiveWrap: {
    justifyContent: 'center',
    paddingLeft: spacing.sm,
  },
  swipeArchiveButton: {
    alignItems: 'center',
    backgroundColor: colors.statusFail,
    borderRadius: radii.md,
    flex: 1,
    gap: spacing.xs,
    justifyContent: 'center',
    minWidth: 82,
    paddingHorizontal: spacing.md,
  },
  swipeArchiveText: {
    color: '#ffffff',
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  runCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderWidth: 1,
    borderRadius: radii.md,
    flex: 1,
    padding: spacing.lg,
  },
  rootRunCard: {
    borderColor: colors.accent + '55',
  },
  // Eval runs stay in the list but read as evals at a glance, as in Command Center.
  evalRunCard: {
    borderLeftColor: colors.accent,
    borderLeftWidth: 3,
  },
  evalBadge: {
    borderColor: colors.accent,
    borderRadius: 4,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  evalBadgeText: { color: colors.accent },
  runComparePreview: {
    backgroundColor: colors.bgInput,
    borderColor: colors.accent + '24',
    borderRadius: radii.lg,
    borderWidth: 1,
    marginTop: spacing.md,
    padding: spacing.xs,
  },
  evidenceSignalRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  evidenceSignalRowCompact: {
    marginTop: spacing.sm,
  },
  evidenceSignalEyebrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  evidenceSignalChip: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  videoSignalChip: {
    backgroundColor: colors.statusWarn + '18',
    borderColor: colors.statusWarn + '66',
  },
  compareSignalChip: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
  },
  evidenceSignalText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  videoSignalText: {
    color: colors.statusWarn,
  },
  compareSignalText: {
    color: colors.accent,
  },
  runBadgeRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  familyRunPositionBadge: {
    backgroundColor: colors.bgInput,
    borderColor: colors.accent + '55',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  familyRunPositionText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  projectBadge: {
    borderRadius: 999,
    borderWidth: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  statusCluster: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs + 2,
  },
  runWatchButton: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm,
    borderWidth: 1,
    height: 24,
    justifyContent: 'center',
    width: 24,
  },
  runWatchButtonActive: {
    backgroundColor: colors.statusWarn + '20',
    borderColor: colors.statusWarn + '88',
  },
  runWatchText: {
    color: colors.textMuted,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 15,
  },
  runWatchTextActive: {
    color: colors.statusWarn,
  },
  flowBadge: { paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderRadius: radii.sm },
  statusBadge: {
    alignItems: 'center',
    borderRadius: radii.sm,
    flexDirection: 'row',
    gap: spacing.xs + 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  badgeText: { fontSize: fonts.sizeXs, fontWeight: '600' },
  runSummary: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    marginTop: spacing.xs,
  },
  tagRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  tagChip: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '55',
    borderRadius: 999,
    borderWidth: 1,
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: spacing.sm,
  },
  quickActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  quickActionButton: {
    backgroundColor: colors.accent + '14',
    borderColor: colors.accent + '55',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  quickActionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  runCardActionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: spacing.sm,
  },
  runCardArchiveButton: {
    backgroundColor: colors.statusWarn + '18',
    borderColor: colors.statusWarn + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  runCardArchiveButtonDisabled: {
    opacity: 0.45,
  },
  runCardArchiveText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  archiveErrorBanner: {
    alignItems: 'center',
    backgroundColor: colors.statusFail + '18',
    borderBottomColor: colors.statusFail + '44',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  archiveErrorText: {
    color: colors.statusFail,
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  archiveErrorDismiss: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});

export default withViewState(RunsScreen);
