import React from 'react';
import { ScrollView, Text, View } from 'react-native';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../../lib/artifact-url';
import { recipeWorkspaceScopeLabel } from '../../../lib/workspace-navigation';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import {
  familyFocusedArtifactKindLabel,
  shouldOpenFamilyFocusedArtifactAsDiff,
} from './family-workspace-helpers';
import { FamilyCockpitAction, FamilyCockpitTile } from './FamilyWorkspacePrimitives';

export interface FamilyFocusedArtifactCardProps {
  artifactPath: string;
  recipeRunId: string;
  prNumber?: number | null;
  onOpenRun: () => void;
  onOpenRecipe: () => void;
  onOpenArtifact: () => void;
  onOpenFiles: () => void;
  onOpenDiff: () => void;
  comparePairCount: number;
  onOpenCompare: () => void;
  onOpenSlot: () => void;
  onOpenTerminal: () => void;
  onOpenPR: () => void;
  slotAvailable: boolean;
}

export const FamilyFocusedArtifactCard = React.memo(function FamilyFocusedArtifactCard({
  artifactPath,
  recipeRunId,
  prNumber,
  onOpenRun,
  onOpenRecipe,
  onOpenArtifact,
  onOpenFiles,
  onOpenDiff,
  comparePairCount,
  onOpenCompare,
  onOpenSlot,
  onOpenTerminal,
  onOpenPR,
  slotAvailable,
}: FamilyFocusedArtifactCardProps) {
  const artifactKind = familyFocusedArtifactKindLabel(artifactPath);
  const isDiff = shouldOpenFamilyFocusedArtifactAsDiff(artifactPath);
  const recipeScoped = recipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM;
  const recipeScopeLabel = recipeWorkspaceScopeLabel(recipeRunId);

  return (
    <View style={styles.familyFocusedArtifactCard}>
      <View style={styles.familyCockpitHeader}>
        <View style={styles.familyCockpitTitleBlock}>
          <Text style={styles.familyFocusedArtifactEyebrow}>Focused artifact</Text>
          <Text style={styles.familyFocusedArtifactPath} numberOfLines={2}>
            {artifactPath}
          </Text>
          <Text style={styles.familyFocusedArtifactMeta} numberOfLines={1}>
            {artifactKind} · {recipeScoped ? 'recipe context' : 'decision evidence'}
          </Text>
        </View>
        <FamilyCockpitAction
          label={isDiff ? 'Open diff' : 'Open'}
          onPress={isDiff ? onOpenDiff : onOpenArtifact}
          primary
        />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.familyCockpitRail}
      >
        <FamilyCockpitTile label="Files" value="context" onPress={onOpenFiles} />
        <FamilyCockpitTile label="Recipe files" value={recipeScopeLabel} onPress={onOpenRecipe} />
        <FamilyCockpitTile
          label="Before→After"
          value={comparePairCount > 0 ? String(comparePairCount) : '-'}
          onPress={onOpenCompare}
          disabled={comparePairCount === 0}
        />
        <FamilyCockpitTile label="Diff" value={isDiff ? 'focused' : 'run'} onPress={onOpenDiff} />
        <FamilyCockpitTile label="Run" value="detail" onPress={onOpenRun} />
        <FamilyCockpitTile
          label="Slot"
          value={slotAvailable ? 'workspace' : '-'}
          onPress={onOpenSlot}
          disabled={!slotAvailable}
        />
        <FamilyCockpitTile
          label="Terminal"
          value={slotAvailable ? 'live' : '-'}
          onPress={onOpenTerminal}
          disabled={!slotAvailable}
        />
        <FamilyCockpitTile
          label="PR"
          value={prNumber ? `#${prNumber}` : '-'}
          onPress={onOpenPR}
          disabled={!prNumber}
        />
      </ScrollView>
    </View>
  );
});
