import React from 'react';
import { Text, View } from 'react-native';

import {
  type FamilyObservabilityArtifact,
  type FamilyObservabilityRunSummary,
  type RecipeRunArtifactGroup,
  type RunDecision,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { type VisualArtifactPair } from '../../../lib/artifact-url';
import { colors } from '../../../lib/theme';
import { artifactFilterParamForWorkspaceNav } from '../../../lib/workspace-navigation';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import {
  formatRecipeMetricValue,
  formatRunDiffValue,
  recipeRunIdForVisualPair,
  resolveRetroEvidenceState,
} from './family-workspace-helpers';
import { RetroActionBar, RetroEvidencePreview } from './RetroEvidencePreview';

export interface FocusedRunRetroBoxProps {
  run: FamilyObservabilityRunSummary;
  retrospective: RunDecision;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  recipeRuns: RecipeRunArtifactGroup[];
  recipePrimaryVisualPair: VisualArtifactPair | null;
  recipePairCount: number;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenRecipeArtifact: (
    recipeRunId: string,
    artifactPath: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
  onOpenRecipeCompare: () => void;
  onOpenDiff: () => void;
  onOpenPR: () => void;
  onOpenSlot: () => void;
  onOpenTerminal: () => void;
  onOpenDecision: (decisionId: string) => void;
}

export const FocusedRunRetroBox = React.memo(function FocusedRunRetroBox(
  props: FocusedRunRetroBoxProps,
) {
  const { run, retrospective, gatewayUrl, artifactAuthHeaders, recipeRuns } = props;
  const retro = resolveRetroEvidenceState(run, retrospective, gatewayUrl, props.recipePairCount);
  const { primaryArtifactPath, primaryVisualPair } = retro;
  const retroTone = retrospective.resolvedAt ? colors.statusOk : colors.statusWarn;
  const openRetroEvidence = primaryArtifactPath
    ? () => props.onOpenArtifact(primaryArtifactPath)
    : props.onOpenArtifacts;
  const fallbackSummary =
    retro.payload?.deltaLearnings ??
    retro.payload?.workerLearnings ??
    retro.payload?.reviewSummary ??
    retrospective.description;

  return (
    <View style={styles.focusRetroBox}>
      <View style={styles.focusRetroHeader}>
        <Text style={[styles.focusRetroLabel, { color: retroTone }]}>
          {retrospective.resolvedAt ? 'Retrospective recorded' : 'Retrospective pending'}
        </Text>
        <Text style={styles.focusRetroMeta}>
          {retro.payload?.outcome ?? retrospective.resolvedAction ?? 'review'}
        </Text>
      </View>
      <Text style={styles.focusRetroText} numberOfLines={3}>
        {fallbackSummary}
      </Text>
      {retro.payload?.commentsTriageSummary ? (
        <Text style={styles.focusRetroMeta} numberOfLines={1}>
          Comments: {retro.payload.commentsTriageSummary.total} total ·{' '}
          {retro.payload.commentsTriageSummary.real} real ·{' '}
          {retro.payload.commentsTriageSummary.fixed} fixed
        </Text>
      ) : null}
      {retro.primaryArtifactPath ? (
        <Text style={styles.retroEvidencePath} numberOfLines={1}>
          Evidence: {retro.primaryArtifactPath}
          {retro.artifacts.length > 1 ? ` +${retro.artifacts.length - 1}` : ''}
        </Text>
      ) : null}
      {retro.artifacts.length > 0 ? (
        <RetroEvidencePreview
          run={run}
          artifacts={retro.artifacts}
          gatewayUrl={gatewayUrl}
          artifactAuthHeaders={artifactAuthHeaders}
          onOpenVisual={props.onOpenVisual}
          onOpenDocument={props.onOpenDocument}
          onOpenDiffArtifact={props.onOpenDiffArtifact}
          onOpenArtifact={props.onOpenArtifact}
          onOpenArtifacts={props.onOpenArtifacts}
        />
      ) : null}
      {!retro.primaryVisualPair && props.recipePrimaryVisualPair ? (
        <View style={styles.retroEvidencePreview}>
          <BeforeAfterPreview
            pair={props.recipePrimaryVisualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={(artifactPath) => {
              props.onOpenRecipeArtifact(
                recipeRunIdForVisualPair(recipeRuns, props.recipePrimaryVisualPair),
                artifactPath,
                artifactFilterParamForWorkspaceNav('compare'),
              );
            }}
            eyebrow="Recipe evidence"
            title="Recipe before → after"
            hint="Retro fallback"
            imageHeight={74}
          />
        </View>
      ) : null}
      <RetroActionBar
        run={run}
        resolved={Boolean(retrospective.resolvedAt)}
        artifactCount={retro.artifacts.length}
        disableEvidenceWhenEmpty
        comparePairCount={retro.comparePairCount}
        recipeValue={formatRecipeMetricValue(props.recipeArtifactCount, props.recipeAvailable, '…')}
        recipeAvailable={props.recipeAvailable}
        diffValue={formatRunDiffValue(run, 'files')}
        onOpenDecision={() => props.onOpenDecision(retrospective.id)}
        onOpenEvidence={openRetroEvidence}
        onOpenCompare={() => {
          if (primaryVisualPair) props.onOpenArtifact(primaryVisualPair.after.path);
          else props.onOpenRecipeCompare();
        }}
        onOpenRecipe={props.onOpenRecipe}
        onOpenDiff={props.onOpenDiff}
        onOpenPR={props.onOpenPR}
        onOpenSlot={props.onOpenSlot}
        onOpenTerminal={props.onOpenTerminal}
      />
    </View>
  );
});
