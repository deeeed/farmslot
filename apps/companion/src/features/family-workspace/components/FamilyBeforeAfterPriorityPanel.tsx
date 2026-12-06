import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { type VisualArtifactPair } from '../../../lib/artifact-url';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { formatRecipeMetricValue } from './family-workspace-helpers';
import { FamilyCockpitTile } from './FamilyWorkspacePrimitives';

export interface FamilyBeforeAfterPriorityPanelProps {
  pair: VisualArtifactPair;
  pairCount: number;
  authHeaders: Record<string, string>;
  recipeFallback: boolean;
  artifactCount: number;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  diffValue: string;
  slotId?: string | null;
  prNumber?: number | null;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenCompare: () => void;
  onOpenEvidence: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenRun: () => void;
  onOpenRetros: () => void;
  onOpenTerminal: () => void;
  onOpenPR: () => void;
}

export const FamilyBeforeAfterPriorityPanel = React.memo(function FamilyBeforeAfterPriorityPanel({
  pair,
  pairCount,
  authHeaders,
  recipeFallback,
  artifactCount,
  recipeArtifactCount,
  recipeAvailable,
  diffValue,
  slotId,
  prNumber,
  onOpenArtifact,
  onOpenCompare,
  onOpenEvidence,
  onOpenRecipe,
  onOpenDiff,
  onOpenRun,
  onOpenRetros,
  onOpenTerminal,
  onOpenPR,
}: FamilyBeforeAfterPriorityPanelProps) {
  return (
    <View style={styles.familyBeforeAfterPriorityPanel}>
      <BeforeAfterPreview
        pair={pair}
        authHeaders={authHeaders}
        onOpenArtifact={onOpenArtifact}
        eyebrow={recipeFallback ? 'Recipe evidence' : 'Review first'}
        title={recipeFallback ? 'Recipe before → after' : 'Family before → after evidence'}
        hint={`${pairCount} pair${pairCount === 1 ? '' : 's'}`}
        imageHeight={88}
      />
      <View style={styles.familyBeforeAfterPriorityActions}>
        <Text style={styles.familyBeforeAfterPriorityCopy}>
          {recipeFallback
            ? 'Recipe evidence has the clearest visible delta for the selected family run.'
            : 'Start from the visible delta, then drill into runs, artifacts, retros, or the ledger.'}
        </Text>
        <Pressable style={styles.familyBeforeAfterPriorityButton} onPress={onOpenCompare}>
          <Text style={styles.familyBeforeAfterPriorityButtonText}>Compare evidence</Text>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.familyBeforeAfterPriorityRail}
      >
        <FamilyCockpitTile
          label="Evidence"
          value={String(artifactCount)}
          onPress={onOpenEvidence}
        />
        <FamilyCockpitTile
          label="Recipe"
          value={formatRecipeMetricValue(recipeArtifactCount, recipeAvailable, 'loading')}
          onPress={onOpenRecipe}
          disabled={recipeAvailable === false}
        />
        <FamilyCockpitTile label="Diff" value={diffValue} onPress={onOpenDiff} />
        <FamilyCockpitTile label="Run" value="detail" onPress={onOpenRun} />
        <FamilyCockpitTile label="Retros" value="family" onPress={onOpenRetros} />
        <FamilyCockpitTile
          label="Terminal"
          value={slotId ? 'live' : '-'}
          onPress={onOpenTerminal}
          disabled={!slotId}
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
