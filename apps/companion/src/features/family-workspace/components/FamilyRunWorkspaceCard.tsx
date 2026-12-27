import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalRunIdentityView,
  type FamilyObservabilityArtifact,
  type FamilyObservabilityRunSummary,
  type RecipeRunArtifactGroup,
  type Run,
  type TaskProgressStructured,
} from '@farmslot/protocol';

import { EvalRunIdentity } from '../../../components/EvalRunIdentity';
import { RunTitle } from '../../../components/RunTitle';
import { TaskProgressPanel } from '../../../components/TaskProgressPanel';
import {
  artifactUrl,
  artifactUrlForEntry,
  groupVisualArtifactPairs,
} from '../../../lib/artifact-url';
import { selectSlotRecipeArtifactsForPreviewScope } from '../../../lib/slot-workspace';
import { baseStyles, colors } from '../../../lib/theme';
import {
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
} from '../../../lib/workspace-decisions';
import { artifactFilterParamForWorkspaceNav } from '../../../lib/workspace-navigation';
import { STATUS_COLORS } from '../family-workspace-model';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { recipeRunIdForVisualPair } from './family-workspace-helpers';
import { FamilyDecisionSignalsPanel } from './FamilyDecisionSignalsPanel';
import { FocusedRunEvidencePreview } from './FocusedRunEvidencePreview';
import { FocusedRunRecipeQualityPanel } from './FocusedRunRecipeQualityPanel';
import { FocusedRunRetroBox } from './FocusedRunRetroBox';
import {
  type FallbackTaskProgress,
  FocusedRunActionsRow,
  FocusedRunMetricsGrid,
} from './FocusedRunWorkspaceSections';

export interface FamilyRunWorkspaceCardProps {
  run: FamilyObservabilityRunSummary;
  activeRunId?: string;
  onFocusRun: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenArtifact: (artifactPath: string) => void;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  selectedFullRun: Run | null;
  activeTaskProgress: TaskProgressStructured | null;
  fallbackTaskProgress: FallbackTaskProgress;
  taskProgressError?: string | null;
  recipeRuns: RecipeRunArtifactGroup[];
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenRecipe: () => void;
  onOpenRecipeArtifact: (
    recipeRunId: string,
    artifactPath: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
  onOpenDiff: () => void;
  onOpenTerminal: () => void;
  onOpenSlot: () => void;
  onOpenPR: () => void;
  onOpenDecision: (decisionId: string) => void;
}

function resolveFocusedRunCompareState(props: FamilyRunWorkspaceCardProps) {
  const { run, gatewayUrl, recipeRuns, onOpenRecipe, onOpenRecipeArtifact } = props;
  const runPairs = groupVisualArtifactPairs(run.artifacts, (artifact) =>
    artifactUrl(gatewayUrl, run.runId, artifact.path),
  ).pairs;
  const runPrimaryVisualPair = runPairs[0] ?? null;
  const recipePairs = groupVisualArtifactPairs(
    selectSlotRecipeArtifactsForPreviewScope(recipeRuns, null),
    (artifact) => artifactUrlForEntry(gatewayUrl, run.runId, artifact),
  ).pairs;
  const recipePrimaryVisualPair = recipePairs[0] ?? null;
  const recipePairCount = recipePairs.length;
  const comparePairCount = runPairs.length > 0 ? runPairs.length : recipePairCount;
  const openRecipeCompare = () => {
    if (!recipePrimaryVisualPair) {
      onOpenRecipe();
      return;
    }
    onOpenRecipeArtifact(
      recipeRunIdForVisualPair(recipeRuns, recipePrimaryVisualPair),
      recipePrimaryVisualPair.after.path,
      artifactFilterParamForWorkspaceNav('compare'),
    );
  };
  const openRunCompare = runPrimaryVisualPair
    ? () => props.onOpenArtifact(runPrimaryVisualPair.after.path)
    : recipePrimaryVisualPair
      ? openRecipeCompare
      : props.onOpenArtifacts;
  return {
    recipePrimaryVisualPair,
    recipePairCount,
    comparePairCount,
    openRecipeCompare,
    openRunCompare,
  };
}

const FocusedRunCardHeader = React.memo(function FocusedRunCardHeader({
  run,
  selected,
  onFocusRun,
}: {
  run: FamilyObservabilityRunSummary;
  selected: boolean;
  onFocusRun: () => void;
}) {
  const statusColor = STATUS_COLORS[run.status] ?? colors.textMuted;
  const evalIdentity = evalRunIdentityView(run);
  return (
    <>
      <View style={styles.focusRunHeader}>
        <View style={[styles.runStatusBadge, { backgroundColor: `${statusColor}22` }]}>
          <Text style={[styles.runStatusText, { color: statusColor }]}>{run.status}</Text>
        </View>
        <Pressable style={styles.focusRunSelectButton} onPress={onFocusRun}>
          <Text style={styles.focusRunSelectText}>{selected ? 'Selected' : 'Focus'}</Text>
        </Pressable>
      </View>
      <Text style={styles.focusRunTitle} numberOfLines={2}>
        {evalIdentity?.title ?? run.ticketOrPr}
      </Text>
      <Text style={styles.focusRunMeta} numberOfLines={1}>
        {run.flowType} · {run.lane}
        {run.slotId ? ` · ${run.slotId}` : ''}
      </Text>
      {evalIdentity ? (
        <EvalRunIdentity view={evalIdentity} detail showId />
      ) : run.summary ? (
        <RunTitle style={baseStyles.textSecondary} title={run.summary} />
      ) : null}
    </>
  );
});

export const FamilyRunWorkspaceCard = React.memo(function FamilyRunWorkspaceCard(
  props: FamilyRunWorkspaceCardProps,
) {
  const { run, activeTaskProgress, fallbackTaskProgress } = props;
  const readyDecision = selectReadyWorkspaceDecision(run);
  const reviewGateDecision = selectReviewGateWorkspaceDecision(run);
  const retrospective = selectRetrospectiveWorkspaceDecision(run);
  const selected = props.activeRunId === run.runId;
  const compare = resolveFocusedRunCompareState(props);

  return (
    <View style={[styles.focusRunCard, selected && styles.focusRunCardActive]}>
      <FocusedRunCardHeader run={run} selected={selected} onFocusRun={props.onFocusRun} />
      <FocusedRunMetricsGrid
        run={run}
        readyDecision={readyDecision}
        reviewGateDecision={reviewGateDecision}
        retrospective={retrospective}
        comparePairCount={compare.comparePairCount}
        recipeArtifactCount={props.recipeArtifactCount}
        recipeAvailable={props.recipeAvailable}
        activeTaskProgress={activeTaskProgress}
        fallbackTaskProgress={fallbackTaskProgress}
        onOpenArtifacts={props.onOpenArtifacts}
        onOpenDiff={props.onOpenDiff}
        onOpenDecision={props.onOpenDecision}
        onOpenRunCompare={compare.openRunCompare}
        onOpenRecipe={props.onOpenRecipe}
        onOpenTerminal={props.onOpenTerminal}
      />
      {activeTaskProgress ? (
        <TaskProgressPanel
          run={props.selectedFullRun}
          progress={activeTaskProgress}
          error={props.taskProgressError}
          compact
        />
      ) : fallbackTaskProgress ? (
        <TaskProgressPanel summary={fallbackTaskProgress} error={props.taskProgressError} compact />
      ) : null}
      {run.artifacts.length > 0 ? (
        <FocusedRunEvidencePreview
          run={run}
          gatewayUrl={props.gatewayUrl}
          artifactAuthHeaders={props.artifactAuthHeaders}
          onOpenArtifacts={props.onOpenArtifacts}
          onOpenArtifact={props.onOpenArtifact}
          onOpenVisual={props.onOpenVisual}
          onOpenDocument={props.onOpenDocument}
          onOpenDiffArtifact={props.onOpenDiffArtifact}
        />
      ) : null}
      <FocusedRunRecipeQualityPanel
        run={run}
        gatewayUrl={props.gatewayUrl}
        artifactAuthHeaders={props.artifactAuthHeaders}
        recipeRuns={props.recipeRuns}
        onOpenRecipe={props.onOpenRecipe}
        onOpenRecipeArtifact={props.onOpenRecipeArtifact}
        onOpenArtifacts={props.onOpenArtifacts}
      />
      {retrospective ? (
        <FocusedRunRetroBox
          run={run}
          retrospective={retrospective}
          gatewayUrl={props.gatewayUrl}
          artifactAuthHeaders={props.artifactAuthHeaders}
          recipeRuns={props.recipeRuns}
          recipePrimaryVisualPair={compare.recipePrimaryVisualPair}
          recipePairCount={compare.recipePairCount}
          recipeArtifactCount={props.recipeArtifactCount}
          recipeAvailable={props.recipeAvailable}
          onOpenVisual={props.onOpenVisual}
          onOpenDocument={props.onOpenDocument}
          onOpenDiffArtifact={props.onOpenDiffArtifact}
          onOpenArtifact={props.onOpenArtifact}
          onOpenArtifacts={props.onOpenArtifacts}
          onOpenRecipe={props.onOpenRecipe}
          onOpenRecipeArtifact={props.onOpenRecipeArtifact}
          onOpenRecipeCompare={compare.openRecipeCompare}
          onOpenDiff={props.onOpenDiff}
          onOpenPR={props.onOpenPR}
          onOpenSlot={props.onOpenSlot}
          onOpenTerminal={props.onOpenTerminal}
          onOpenDecision={props.onOpenDecision}
        />
      ) : null}
      <FamilyDecisionSignalsPanel
        run={run}
        onOpenDecision={props.onOpenDecision}
        onOpenArtifacts={props.onOpenArtifacts}
        onOpenCompare={compare.openRunCompare}
        onOpenDiff={props.onOpenDiff}
      />
      <FocusedRunActionsRow
        run={run}
        comparePairCount={compare.comparePairCount}
        recipeAvailable={props.recipeAvailable}
        readyDecision={readyDecision}
        reviewGateDecision={reviewGateDecision}
        retrospective={retrospective}
        onOpenRun={props.onOpenRun}
        onOpenArtifacts={props.onOpenArtifacts}
        onOpenRunCompare={compare.openRunCompare}
        onOpenRecipe={props.onOpenRecipe}
        onOpenDiff={props.onOpenDiff}
        onOpenPR={props.onOpenPR}
        onOpenDecision={props.onOpenDecision}
        onOpenSlot={props.onOpenSlot}
        onOpenTerminal={props.onOpenTerminal}
      />
    </View>
  );
});
