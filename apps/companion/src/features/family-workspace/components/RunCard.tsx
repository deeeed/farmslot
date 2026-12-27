import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalRunIdentityView,
  type FamilyObservabilityRunSummary,
  type RunDecision,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { EvalRunIdentity } from '../../../components/EvalRunIdentity';
import { RunTitle } from '../../../components/RunTitle';
import { artifactUrl, groupVisualArtifactPairs } from '../../../lib/artifact-url';
import { baseStyles, colors } from '../../../lib/theme';
import {
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
} from '../../../lib/workspace-decisions';
import { type FamilyRecipeEvidenceSummary, STATUS_COLORS } from '../family-workspace-model';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { formatRecipeCountFallbackValue, formatRunDiffValue } from './family-workspace-helpers';
import { DecisionGateButtons, InlineActionButton, Metric } from './FamilyWorkspacePrimitives';

const RunCardMetrics = React.memo(function RunCardMetrics({
  run,
  recipeValue,
  recipeAvailable,
  diffValue,
  comparePairCount,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenPrimaryCompare,
  onOpenSlot,
}: {
  run: FamilyObservabilityRunSummary;
  recipeValue: string;
  recipeAvailable?: boolean;
  diffValue: string;
  comparePairCount: number;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenPrimaryCompare: () => void;
  onOpenSlot: () => void;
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
        label="Recipe files"
        value={recipeValue}
        compact
        onPress={onOpenRecipe}
        disabled={recipeAvailable === false}
      />
      <Metric
        label="Diff view"
        value={diffValue}
        compact
        onPress={onOpenDiff}
        disabled={!run.diffStat.available && !run.slotId}
      />
      <Metric
        label="Before→After"
        value={String(comparePairCount)}
        compact
        onPress={onOpenPrimaryCompare}
        disabled={comparePairCount === 0}
      />
      <Metric
        label="Slot"
        value={run.slotId ?? '-'}
        compact
        onPress={onOpenSlot}
        disabled={!run.slotId}
      />
    </View>
  );
});

const RunCardActions = React.memo(function RunCardActions({
  run,
  active,
  comparePairCount,
  recipeAvailable,
  readyDecision,
  reviewGateDecision,
  retroDecision,
  onFocusRun,
  onOpenRun,
  onOpenArtifacts,
  onOpenPrimaryCompare,
  onOpenRecipe,
  onOpenDiff,
  onOpenPR,
  onOpenDecision,
  onOpenSlot,
  onOpenTerminal,
}: {
  run: FamilyObservabilityRunSummary;
  active: boolean;
  comparePairCount: number;
  recipeAvailable?: boolean;
  readyDecision: RunDecision | null;
  reviewGateDecision: RunDecision | null;
  retroDecision: RunDecision | null;
  onFocusRun: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenPrimaryCompare: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenPR: () => void;
  onOpenDecision: (decisionId: string) => void;
  onOpenSlot: () => void;
  onOpenTerminal: () => void;
}) {
  return (
    <View style={styles.runActions}>
      <InlineActionButton
        label={active ? 'Focused' : 'Focus'}
        active={active}
        disabled={active}
        onPress={onFocusRun}
      />
      <InlineActionButton label="Run detail" onPress={onOpenRun} />
      <InlineActionButton label="Evidence files" onPress={onOpenArtifacts} />
      {comparePairCount > 0 ? (
        <InlineActionButton label="Before→After" onPress={onOpenPrimaryCompare} />
      ) : null}
      {recipeAvailable ? <InlineActionButton label="Recipe files" onPress={onOpenRecipe} /> : null}
      {run.diffStat.available || run.slotId ? (
        <InlineActionButton label="Diff view" onPress={onOpenDiff} />
      ) : null}
      {run.prNumber ? <InlineActionButton label="PR" onPress={onOpenPR} /> : null}
      <DecisionGateButtons
        readyDecision={readyDecision}
        reviewGateDecision={reviewGateDecision}
        retroDecision={retroDecision}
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

export interface RunCardProps {
  run: FamilyObservabilityRunSummary;
  active: boolean;
  recipeEvidence: FamilyRecipeEvidenceSummary | null;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  onFocusRun: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenCompare: (artifactPath: string) => void;
  onOpenRecipeCompare: (artifactPath?: string) => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenDecision: (decisionId: string) => void;
  onOpenTerminal: () => void;
  onOpenSlot: () => void;
  onOpenPR: () => void;
}

export const RunCard = React.memo(function RunCard({
  run,
  active,
  recipeEvidence,
  recipeArtifactCount,
  recipeAvailable,
  gatewayUrl,
  artifactAuthHeaders,
  onFocusRun,
  onOpenRun,
  onOpenArtifacts,
  onOpenCompare,
  onOpenRecipeCompare,
  onOpenRecipe,
  onOpenDiff,
  onOpenDecision,
  onOpenTerminal,
  onOpenSlot,
  onOpenPR,
}: RunCardProps) {
  const statusColor = STATUS_COLORS[run.status] ?? colors.textMuted;
  const evalIdentity = evalRunIdentityView(run);
  const readyDecision = selectReadyWorkspaceDecision(run);
  const reviewGateDecision = selectReviewGateWorkspaceDecision(run);
  const retroDecision = selectRetrospectiveWorkspaceDecision(run);
  const recipeValue = formatRecipeCountFallbackValue(recipeArtifactCount, recipeAvailable);
  const diffValue = formatRunDiffValue(run, 'additions');
  const visualPairSummary = groupVisualArtifactPairs(run.artifacts, (artifact) =>
    artifactUrl(gatewayUrl, run.runId, artifact.path),
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  const recipePairCount = recipeEvidence?.pairCount ?? 0;
  const recipePrimaryVisualPair = recipeEvidence?.primaryPair ?? null;
  const comparePairCount =
    visualPairSummary.pairs.length > 0 ? visualPairSummary.pairs.length : recipePairCount;
  const previewPair = primaryVisualPair ?? recipePrimaryVisualPair;
  const previewPairIsRecipe = !primaryVisualPair && Boolean(recipePrimaryVisualPair);
  const openPrimaryCompare = () => {
    if (primaryVisualPair) onOpenCompare(primaryVisualPair.after.path);
    else onOpenRecipeCompare();
  };

  return (
    <Pressable style={[styles.runCard, active && styles.runCardActive]} onPress={onFocusRun}>
      <View style={styles.headerRow}>
        <View style={styles.runTitleBlock}>
          <Text style={styles.runTitle} numberOfLines={evalIdentity ? 2 : 1}>
            {evalIdentity?.title ?? run.ticketOrPr}
          </Text>
          <Text style={baseStyles.textMuted} numberOfLines={1}>
            {run.flowType} · {run.lane}
            {run.variant ? ` · ${run.variant}` : ''}
          </Text>
        </View>
        <View style={[styles.runStatusBadge, { backgroundColor: `${statusColor}22` }]}>
          <Text style={[styles.runStatusText, { color: statusColor }]}>{run.status}</Text>
        </View>
      </View>
      {evalIdentity ? (
        <EvalRunIdentity view={evalIdentity} showId />
      ) : run.summary ? (
        <RunTitle style={baseStyles.textSecondary} title={run.summary} />
      ) : null}
      <RunCardMetrics
        run={run}
        recipeValue={recipeValue}
        recipeAvailable={recipeAvailable}
        diffValue={diffValue}
        comparePairCount={comparePairCount}
        onOpenArtifacts={onOpenArtifacts}
        onOpenRecipe={onOpenRecipe}
        onOpenDiff={onOpenDiff}
        onOpenPrimaryCompare={openPrimaryCompare}
        onOpenSlot={onOpenSlot}
      />
      {previewPair ? (
        <View style={styles.runCardComparePreview}>
          <BeforeAfterPreview
            pair={previewPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={(artifactPath) => {
              if (previewPairIsRecipe) onOpenRecipeCompare(artifactPath);
              else onOpenCompare(artifactPath);
            }}
            eyebrow={previewPairIsRecipe ? 'Recipe evidence' : 'Run evidence'}
            title={previewPairIsRecipe ? 'Recipe before → after' : 'Run before → after'}
            hint="Tap side"
            imageHeight={58}
          />
        </View>
      ) : null}
      <RunCardActions
        run={run}
        active={active}
        comparePairCount={comparePairCount}
        recipeAvailable={recipeAvailable}
        readyDecision={readyDecision}
        reviewGateDecision={reviewGateDecision}
        retroDecision={retroDecision}
        onFocusRun={onFocusRun}
        onOpenRun={onOpenRun}
        onOpenArtifacts={onOpenArtifacts}
        onOpenPrimaryCompare={openPrimaryCompare}
        onOpenRecipe={onOpenRecipe}
        onOpenDiff={onOpenDiff}
        onOpenPR={onOpenPR}
        onOpenDecision={onOpenDecision}
        onOpenSlot={onOpenSlot}
        onOpenTerminal={onOpenTerminal}
      />
    </Pressable>
  );
});
