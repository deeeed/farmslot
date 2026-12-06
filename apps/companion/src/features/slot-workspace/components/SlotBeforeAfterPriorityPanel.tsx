import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import type { ArtifactHttpHeaders, VisualArtifactPair } from '../../../lib/artifact-url';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { WorkspaceAction } from './SlotWorkspacePrimitives';

export interface SlotBeforeAfterPriorityPanelProps {
  pair: VisualArtifactPair;
  pairCount: number;
  authHeaders: ArtifactHttpHeaders;
  artifactCount: number;
  recipeCount: number | null;
  recipeAvailable?: boolean;
  diffValue: string;
  eyebrow?: string;
  title?: string;
  copy?: string;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenCompare: () => void;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenTerminal: () => void;
}

export function SlotBeforeAfterPriorityPanel({
  pair,
  pairCount,
  authHeaders,
  artifactCount,
  recipeCount,
  recipeAvailable,
  diffValue,
  eyebrow = 'Review first',
  title = 'Before → After evidence',
  copy = 'Confirm the visible delta before approving or retrying this slot.',
  onOpenArtifact,
  onOpenCompare,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenTerminal,
}: SlotBeforeAfterPriorityPanelProps) {
  return (
    <View style={styles.slotBeforeAfterPriorityPanel}>
      <BeforeAfterPreview
        pair={pair}
        authHeaders={authHeaders}
        onOpenArtifact={onOpenArtifact}
        eyebrow={eyebrow}
        title={title}
        hint={`${pairCount} pair${pairCount === 1 ? '' : 's'}`}
        imageHeight={88}
      />
      <View style={styles.slotBeforeAfterPriorityActions}>
        <Text style={styles.slotBeforeAfterPriorityCopy}>{copy}</Text>
        <Pressable style={styles.slotBeforeAfterPriorityButton} onPress={onOpenCompare}>
          <Text style={styles.slotBeforeAfterPriorityButtonText}>Compare evidence</Text>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.slotBeforeAfterPriorityRail}
      >
        <WorkspaceAction label="Evidence" value={String(artifactCount)} onPress={onOpenArtifacts} />
        <WorkspaceAction
          label="Recipe"
          value={recipeCount === null ? 'loading' : recipeAvailable ? String(recipeCount) : '-'}
          onPress={onOpenRecipe}
          disabled={recipeAvailable === false}
        />
        <WorkspaceAction label="Diff" value={diffValue} onPress={onOpenDiff} />
        <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
      </ScrollView>
    </View>
  );
}
