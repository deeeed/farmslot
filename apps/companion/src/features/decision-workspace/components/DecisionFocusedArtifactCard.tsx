import React from 'react';
import { ScrollView, Text, View } from 'react-native';

import { shortFamilyId } from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import { artifactFilterParamForArtifactPath } from '../../../lib/workspace-navigation';
import { shortId } from '../decision-workspace-model';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

import { DecisionCockpitAction, DecisionCockpitTile } from './DecisionCockpitPrimitives';

export interface DecisionFocusedArtifactCardProps {
  artifactPath: string;
  runId?: string | null;
  slotId?: string | null;
  familyId?: string | null;
  prNumber?: number | null;
  recipeAvailable?: boolean;
  recipeRunId?: string | null;
  contextLabel: string;
  comparePairCount: number;
  onOpenArtifact: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenCompare: () => void;
  onOpenRun: () => void;
  onOpenSlot: () => void;
  onOpenTerminal: () => void;
  onOpenFamily: () => void;
  onOpenPR: () => void;
}

export const DecisionFocusedArtifactCard = React.memo(function DecisionFocusedArtifactCard({
  artifactPath,
  runId,
  slotId,
  familyId,
  prNumber,
  recipeAvailable,
  recipeRunId,
  contextLabel,
  comparePairCount,
  onOpenArtifact,
  onOpenRecipe,
  onOpenDiff,
  onOpenCompare,
  onOpenRun,
  onOpenSlot,
  onOpenTerminal,
  onOpenFamily,
  onOpenPR,
}: DecisionFocusedArtifactCardProps) {
  const artifactFilter = artifactFilterParamForArtifactPath(artifactPath);
  const isDiff = Boolean(diffArtifactCandidate([{ path: artifactPath }]));
  const artifactKind =
    artifactFilter === 'recipes'
      ? 'recipe file'
      : artifactFilter === 'visual'
        ? 'visual evidence'
        : isDiff
          ? 'diff'
          : 'evidence file';
  const recipeValue =
    recipeRunId && recipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM ? 'selected' : 'current';

  return (
    <View style={styles.focusedArtifactCard}>
      <View style={styles.focusedArtifactHeader}>
        <View style={styles.focusedArtifactTitleBlock}>
          <Text style={styles.focusedArtifactEyebrow}>Focused artifact</Text>
          <Text style={styles.focusedArtifactPath} numberOfLines={2}>
            {artifactPath}
          </Text>
          <Text style={styles.focusedArtifactMeta} numberOfLines={1}>
            {artifactKind} · {contextLabel}
          </Text>
        </View>
        <DecisionCockpitAction
          label={isDiff ? 'Open diff' : 'Open'}
          onPress={isDiff ? onOpenDiff : onOpenArtifact}
          primary
        />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.focusedArtifactActions}
      >
        <DecisionCockpitTile label="Files" value="context" onPress={onOpenArtifact} />
        <DecisionCockpitTile
          label="Recipe files"
          value={recipeAvailable === false ? '-' : recipeValue}
          onPress={onOpenRecipe}
          disabled={!runId || recipeAvailable === false}
        />
        <DecisionCockpitTile
          label="Before→After"
          value={comparePairCount > 0 ? String(comparePairCount) : '-'}
          onPress={onOpenCompare}
          disabled={!runId || comparePairCount === 0}
        />
        <DecisionCockpitTile
          label="Diff"
          value={isDiff ? 'focused' : 'run'}
          onPress={onOpenDiff}
          disabled={!runId}
        />
        <DecisionCockpitTile
          label="Run"
          value={runId ? shortId(runId) : '-'}
          onPress={onOpenRun}
          disabled={!runId}
        />
        <DecisionCockpitTile
          label="Slot"
          value={slotId ? 'workspace' : '-'}
          onPress={onOpenSlot}
          disabled={!slotId}
        />
        <DecisionCockpitTile
          label="Terminal"
          value={slotId ? 'live' : '-'}
          onPress={onOpenTerminal}
          disabled={!slotId}
        />
        <DecisionCockpitTile
          label="Family"
          value={familyId ? shortFamilyId(familyId) : '-'}
          onPress={onOpenFamily}
          disabled={!familyId}
        />
        <DecisionCockpitTile
          label="PR"
          value={prNumber ? `#${prNumber}` : '-'}
          onPress={onOpenPR}
          disabled={!prNumber}
        />
      </ScrollView>
    </View>
  );
});
