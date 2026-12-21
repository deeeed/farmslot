import { useRouter } from 'expo-router';
import React, { useCallback, useContext, useMemo, useRef } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import {
  deriveRunLifecycleView,
  evalRunBadge,
  extractRunArtifactManifest,
  isEvalRun,
  isTerminalRunStatus,
  normalizeRunTags,
  type RunListRow,
} from '@farmslot/protocol';
import { FLOW_COLORS, FLOW_LABELS, RUNNER_COLORS } from '@farmslot/theme';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { RunLinkedTickets } from '../../../components/RunLinkedTickets';
import {
  RunElapsedTime,
  RunPipelineLiveContext,
  RunPipelineMini,
} from '../../../components/RunPipeline';
import { RunTitle } from '../../../components/RunTitle';
import { LivePulseDot } from '../../../components/ui/LivePulseDot';
import {
  type ArtifactHttpHeaders,
  artifactUrlForEntry,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import { companionRunStatusColor, companionRunStatusLabel } from '../../../lib/run-status-display';
import { baseStyles, colors } from '../../../lib/theme';
import { artifactFilterParamForWorkspaceNav } from '../../../lib/workspace-navigation';
import { resolveRunCardHref } from '../../slot-workspace/unified-slot-hud-model';
import { formatRunPositionLabel } from '../runs-list-model';
import { runCardStyles as styles } from '../styles/run-card.styles';

import { ProjectBadge } from './ProjectBadge';
import { RunEvidenceSignals } from './RunEvidenceSignals';
import { isTapWithinSlop, type OpenSwipeRowTracker } from './swipe-to-archive-model';
import { SwipeToArchiveRow } from './SwipeToArchiveRow';

export interface RunCardProps {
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
  openRows: OpenSwipeRowTracker;
  onToggleWatch: (run: RunListRow, event: GestureResponderEvent) => void;
  onArchive: (run: RunListRow) => void;
}

function RunCardHeader({
  run,
  isSingletonFamily,
  runPositionLabel,
  watched,
  liveFocused,
  onPressWatch,
}: {
  run: RunListRow;
  isSingletonFamily: boolean;
  runPositionLabel: string;
  watched: boolean;
  liveFocused: boolean;
  onPressWatch: (event: GestureResponderEvent) => void;
}) {
  const statusColor = companionRunStatusColor(run);
  const statusLabel = companionRunStatusLabel(run);
  const isWorkingRun = deriveRunLifecycleView(run).tone === 'running';
  const showWatchButton = !isTerminalRunStatus(run.status) || watched;
  const evalBadge = evalRunBadge(run);
  const flowColor = FLOW_COLORS[run.flowType] ?? colors.textMuted;
  const runner = run.metrics?.runner;
  const runnerColor = runner ? (RUNNER_COLORS[runner] ?? colors.textMuted) : null;

  return (
    <View style={styles.row}>
      <View style={styles.runBadgeRow}>
        <ProjectBadge project={run.project} />
        {!isSingletonFamily ? (
          <View style={styles.familyRunPositionBadge}>
            <Text style={styles.familyRunPositionText}>{runPositionLabel}</Text>
          </View>
        ) : null}
        <View style={[styles.flowBadge, { backgroundColor: flowColor + '30' }]}>
          <Text style={[styles.badgeText, { color: flowColor }]}>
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
        {runner && runnerColor ? (
          <View style={[styles.flowBadge, { backgroundColor: runnerColor + '30' }]}>
            <Text style={[styles.badgeText, { color: runnerColor }]}>{runner}</Text>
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
            onPress={onPressWatch}
          >
            <Text style={[styles.runWatchText, watched && styles.runWatchTextActive]}>
              {watched ? '★' : '☆'}
            </Text>
          </Pressable>
        ) : null}
        <View style={[styles.statusBadge, { backgroundColor: statusColor + '28' }]}>
          {isWorkingRun ? <LivePulseDot color={statusColor} active={liveFocused} size={6} /> : null}
          <Text style={[styles.badgeText, { color: statusColor }]}>{statusLabel}</Text>
        </View>
      </View>
    </View>
  );
}

function RunCardBody({
  run,
  tags,
  visualPairs,
  artifactAuthHeaders,
  canArchive,
  archiving,
  onOpenArtifact,
  onPressArchive,
}: {
  run: RunListRow;
  tags: readonly string[];
  visualPairs: readonly VisualArtifactPair[];
  artifactAuthHeaders: ArtifactHttpHeaders;
  canArchive: boolean;
  archiving: boolean;
  onOpenArtifact: (artifactPath: string) => void;
  onPressArchive: () => void;
}) {
  const primaryVisualPair = visualPairs[0] ?? null;

  return (
    <>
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
            onOpenArtifact={onOpenArtifact}
            eyebrow="Run evidence"
            title="Before → after"
            hint={`${visualPairs.length} pair${visualPairs.length === 1 ? '' : 's'}`}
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
            onPress={onPressArchive}
          >
            <Text style={styles.runCardArchiveText}>{archiving ? 'Archiving…' : 'Archive'}</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );
}

function useRunCardInteractions({
  run,
  gatewayUrl,
  onToggleWatch,
  onArchive,
}: {
  run: RunListRow;
  gatewayUrl: string;
  onToggleWatch: (run: RunListRow, event: GestureResponderEvent) => void;
  onArchive: (run: RunListRow) => void;
}) {
  const router = useRouter();
  const pressStartX = useRef<number | undefined>(undefined);
  const visualPairSummary = useMemo(
    () =>
      groupVisualArtifactPairs(extractRunArtifactManifest(run), (artifact) =>
        artifactUrlForEntry(gatewayUrl, run.id, artifact),
      ),
    [gatewayUrl, run],
  );
  const tags = useMemo(() => normalizeRunTags(run.tags), [run.tags]);

  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    pressStartX.current = event.nativeEvent.pageX;
  }, []);

  const handleOpenRun = useCallback(
    (event?: GestureResponderEvent) => {
      const startX = pressStartX.current;
      pressStartX.current = undefined;
      // A swipe dropped before it reveals Archive must not open the run.
      if (!isTapWithinSlop(startX, event?.nativeEvent.pageX)) return;
      router.push(resolveRunCardHref(run));
    },
    [router, run],
  );

  const handleOpenArtifact = useCallback(
    (artifactPath: string) => {
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: {
          runId: run.id,
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          filter: artifactFilterParamForWorkspaceNav('compare'),
          artifact: artifactPath,
        },
      });
    },
    [router, run.id],
  );

  const handlePressWatch = useCallback(
    (event: GestureResponderEvent) => {
      onToggleWatch(run, event);
    },
    [onToggleWatch, run],
  );

  const handlePressArchive = useCallback(() => {
    onArchive(run);
  }, [onArchive, run]);

  return {
    visualPairs: visualPairSummary.pairs,
    tags,
    handlePressIn,
    handleOpenRun,
    handleOpenArtifact,
    handlePressWatch,
    handlePressArchive,
  };
}

// Rows re-render only when their run changes, not on every list or store update.
export const RunCard = React.memo(function RunCard({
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
  openRows,
  onToggleWatch,
  onArchive,
}: RunCardProps) {
  const liveFocused = useContext(RunPipelineLiveContext);
  const interactions = useRunCardInteractions({
    run,
    gatewayUrl,
    onToggleWatch,
    onArchive,
  });
  const isSingletonFamily = familyRunCount === 1;
  const runPositionLabel = formatRunPositionLabel(familyRunIndex, familyRunCount, isFamilyRoot);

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
      onPressIn={interactions.handlePressIn}
      onPress={interactions.handleOpenRun}
    >
      <RunCardHeader
        run={run}
        isSingletonFamily={isSingletonFamily}
        runPositionLabel={runPositionLabel}
        watched={watched}
        liveFocused={liveFocused}
        onPressWatch={interactions.handlePressWatch}
      />
      <RunCardBody
        run={run}
        tags={interactions.tags}
        visualPairs={interactions.visualPairs}
        artifactAuthHeaders={artifactAuthHeaders}
        canArchive={canArchive}
        archiving={archiving}
        onOpenArtifact={interactions.handleOpenArtifact}
        onPressArchive={interactions.handlePressArchive}
      />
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
        <SwipeToArchiveRow
          runId={run.id}
          ticketOrPr={run.ticketOrPr}
          archiving={archiving}
          openRows={openRows}
          onArchive={interactions.handlePressArchive}
        >
          {cardPressable}
        </SwipeToArchiveRow>
      ) : (
        cardPressable
      )}
    </View>
  );
});
