import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { shortFamilyId } from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { type VisualArtifactPair } from '../../../lib/artifact-url';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

import { DecisionCockpitTile } from './DecisionCockpitPrimitives';

export interface DecisionBeforeAfterPriorityPanelProps {
  pair: VisualArtifactPair;
  pairCount: number;
  kindLabel: string;
  recipeFallback: boolean;
  authHeaders: Record<string, string>;
  artifactCount: number;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  diffValue: string;
  slotId?: string | null;
  familyId?: string | null;
  prNumber?: number | null;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenCompare: () => void;
  onOpenEvidence: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenRun: () => void;
  onOpenFamily: () => void;
  onOpenTerminal: () => void;
  onOpenPR: () => void;
}

export const DecisionBeforeAfterPriorityPanel = React.memo(
  function DecisionBeforeAfterPriorityPanel({
    pair,
    pairCount,
    kindLabel,
    recipeFallback,
    authHeaders,
    artifactCount,
    recipeArtifactCount,
    recipeAvailable,
    diffValue,
    slotId,
    familyId,
    prNumber,
    onOpenArtifact,
    onOpenCompare,
    onOpenEvidence,
    onOpenRecipe,
    onOpenDiff,
    onOpenRun,
    onOpenFamily,
    onOpenTerminal,
    onOpenPR,
  }: DecisionBeforeAfterPriorityPanelProps) {
    return (
      <View style={styles.beforeAfterPriorityPanel}>
        <BeforeAfterPreview
          pair={pair}
          authHeaders={authHeaders}
          onOpenArtifact={onOpenArtifact}
          eyebrow={recipeFallback ? 'Recipe evidence' : 'Review first'}
          title={recipeFallback ? 'Recipe before → after' : `${kindLabel} before → after`}
          hint={`${pairCount} pair${pairCount === 1 ? '' : 's'}`}
          imageHeight={90}
        />
        <View style={styles.beforeAfterPriorityActions}>
          <Text style={styles.beforeAfterPriorityCopy}>
            {recipeFallback
              ? 'Recipe evidence has the clearest visible delta for this gate.'
              : 'Compare the visible delta before using the decision actions.'}
          </Text>
          <Pressable style={styles.beforeAfterPriorityButton} onPress={onOpenCompare}>
            <Text style={styles.beforeAfterPriorityButtonText}>Compare evidence</Text>
          </Pressable>
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.beforeAfterPriorityRail}
        >
          <DecisionCockpitTile
            label="Evidence"
            value={String(artifactCount)}
            onPress={onOpenEvidence}
          />
          <DecisionCockpitTile
            label="Recipe"
            value={
              recipeArtifactCount === null
                ? 'loading'
                : recipeAvailable
                  ? String(recipeArtifactCount)
                  : '-'
            }
            onPress={onOpenRecipe}
            disabled={recipeAvailable === false}
          />
          <DecisionCockpitTile label="Diff" value={diffValue} onPress={onOpenDiff} />
          <DecisionCockpitTile label="Run" value="detail" onPress={onOpenRun} />
          <DecisionCockpitTile
            label="Family"
            value={familyId ? shortFamilyId(familyId) : '-'}
            onPress={onOpenFamily}
            disabled={!familyId}
          />
          <DecisionCockpitTile
            label="Terminal"
            value={slotId ? 'live' : '-'}
            onPress={onOpenTerminal}
            disabled={!slotId}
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
  },
);
