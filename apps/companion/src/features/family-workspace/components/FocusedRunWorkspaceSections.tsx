import React from 'react';
import { View } from 'react-native';

import {
  type FamilyObservabilityRunSummary,
  type RunDecision,
  type TaskProgressStructured,
} from '@farmslot/protocol';
import { taskProgressPercent } from '@farmslot/review-dispatch';

import { type fallbackTaskProgressSummary } from '../../../lib/task-progress';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import {
  decisionGateStateLabel,
  formatRecipeMetricValue,
  formatRunDiffValue,
} from './family-workspace-helpers';
import { DecisionGateButtons, InlineActionButton, Metric } from './FamilyWorkspacePrimitives';

export type FallbackTaskProgress = ReturnType<typeof fallbackTaskProgressSummary> | null;

function formatProgressMetricValue(
  activeTaskProgress: TaskProgressStructured | null,
  fallbackTaskProgress: FallbackTaskProgress,
): string {
  if (activeTaskProgress) return `${Math.round(taskProgressPercent(activeTaskProgress))}%`;
  if (fallbackTaskProgress?.percent != null) return `${Math.round(fallbackTaskProgress.percent)}%`;
  return fallbackTaskProgress ? 'live' : '-';
}

export const FocusedRunMetricsGrid = React.memo(function FocusedRunMetricsGrid({
  run,
  readyDecision,
  reviewGateDecision,
  retrospective,
  comparePairCount,
  recipeArtifactCount,
  recipeAvailable,
  activeTaskProgress,
  fallbackTaskProgress,
  onOpenArtifacts,
  onOpenDiff,
  onOpenDecision,
  onOpenRunCompare,
  onOpenRecipe,
  onOpenTerminal,
}: {
  run: FamilyObservabilityRunSummary;
  readyDecision: RunDecision | null;
  reviewGateDecision: RunDecision | null;
  retrospective: RunDecision | null;
  comparePairCount: number;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  activeTaskProgress: TaskProgressStructured | null;
  fallbackTaskProgress: FallbackTaskProgress;
  onOpenArtifacts: () => void;
  onOpenDiff: () => void;
  onOpenDecision: (decisionId: string) => void;
  onOpenRunCompare: () => void;
  onOpenRecipe: () => void;
  onOpenTerminal: () => void;
}) {
  return (
    <View style={styles.runMetaGrid}>
      <Metric
        label="Evidence files"
        value={String(run.artifacts.length)}
        compact
        onPress={onOpenArtifacts}
      />
      <Metric
        label="Diff view"
        value={formatRunDiffValue(run, 'full')}
        compact
        onPress={onOpenDiff}
        disabled={!run.diffStat.available && !run.slotId}
      />
      <Metric
        label="Ready gate"
        value={decisionGateStateLabel(readyDecision, 'resolved')}
        compact
        onPress={readyDecision ? () => onOpenDecision(readyDecision.id) : undefined}
        disabled={!readyDecision}
      />
      <Metric
        label="Review gate"
        value={decisionGateStateLabel(reviewGateDecision, 'resolved')}
        compact
        onPress={reviewGateDecision ? () => onOpenDecision(reviewGateDecision.id) : undefined}
        disabled={!reviewGateDecision}
      />
      <Metric
        label="Retro gate"
        value={decisionGateStateLabel(retrospective, 'recorded')}
        compact
        onPress={retrospective ? () => onOpenDecision(retrospective.id) : undefined}
        disabled={!retrospective}
      />
      <Metric
        label="Before→After"
        value={String(comparePairCount)}
        compact
        onPress={onOpenRunCompare}
        disabled={comparePairCount === 0}
      />
      <Metric
        label="Recipe files"
        value={formatRecipeMetricValue(recipeArtifactCount, recipeAvailable, '…')}
        compact
        onPress={onOpenRecipe}
        disabled={recipeAvailable === false}
      />
      <Metric
        label="Progress"
        value={formatProgressMetricValue(activeTaskProgress, fallbackTaskProgress)}
        compact
        onPress={onOpenTerminal}
        disabled={!activeTaskProgress && !fallbackTaskProgress}
      />
    </View>
  );
});

export const FocusedRunActionsRow = React.memo(function FocusedRunActionsRow({
  run,
  comparePairCount,
  recipeAvailable,
  readyDecision,
  reviewGateDecision,
  retrospective,
  onOpenRun,
  onOpenArtifacts,
  onOpenRunCompare,
  onOpenRecipe,
  onOpenDiff,
  onOpenPR,
  onOpenDecision,
  onOpenSlot,
  onOpenTerminal,
}: {
  run: FamilyObservabilityRunSummary;
  comparePairCount: number;
  recipeAvailable?: boolean;
  readyDecision: RunDecision | null;
  reviewGateDecision: RunDecision | null;
  retrospective: RunDecision | null;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenRunCompare: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenPR: () => void;
  onOpenDecision: (decisionId: string) => void;
  onOpenSlot: () => void;
  onOpenTerminal: () => void;
}) {
  return (
    <View style={styles.runActions}>
      <InlineActionButton label="Run detail" onPress={onOpenRun} />
      <InlineActionButton label="Evidence files" onPress={onOpenArtifacts} />
      {comparePairCount > 0 ? (
        <InlineActionButton label="Before→After" onPress={onOpenRunCompare} />
      ) : null}
      {recipeAvailable ? <InlineActionButton label="Recipe files" onPress={onOpenRecipe} /> : null}
      {run.diffStat.available || run.slotId ? (
        <InlineActionButton label="Diff view" onPress={onOpenDiff} />
      ) : null}
      {run.prNumber ? <InlineActionButton label="PR" onPress={onOpenPR} /> : null}
      <DecisionGateButtons
        readyDecision={readyDecision}
        reviewGateDecision={reviewGateDecision}
        retroDecision={retrospective}
        onOpenDecision={onOpenDecision}
      />
      {run.slotId ? (
        <>
          <InlineActionButton label="Slot" onPress={onOpenSlot} />
          <InlineActionButton label="Terminal" onPress={onOpenTerminal} />
        </>
      ) : null}
    </View>
  );
});
