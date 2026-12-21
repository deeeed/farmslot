import { ScrollView, Text, View } from 'react-native';

import { shortFamilyId } from '@farmslot/protocol';

import { diffArtifactCandidate } from '../../../lib/diff';
import {
  artifactFilterParamForArtifactPath,
  recipeWorkspaceScopeLabel,
} from '../../../lib/workspace-navigation';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { WorkspaceAction } from './SlotWorkspacePrimitives';

export interface FocusedSlotArtifactCardProps {
  artifactPath: string;
  recipeRunId: string | null;
  familyId?: string | null;
  prNumber?: number | null;
  onOpenRun: () => void;
  onOpenRecipe: () => void;
  onOpenArtifact: () => void;
  onOpenArtifacts: () => void;
  onOpenDiff: () => void;
  comparePairCount: number;
  onOpenCompare: () => void;
  onOpenTerminal: () => void;
  onOpenFamily: () => void;
  onOpenPR: () => void;
}

export function FocusedSlotArtifactCard({
  artifactPath,
  recipeRunId,
  familyId,
  prNumber,
  onOpenRun,
  onOpenRecipe,
  onOpenArtifact,
  onOpenArtifacts,
  onOpenDiff,
  comparePairCount,
  onOpenCompare,
  onOpenTerminal,
  onOpenFamily,
  onOpenPR,
}: FocusedSlotArtifactCardProps) {
  const artifactKind = focusedArtifactKindLabel(artifactPath);
  const isDiff = shouldOpenFocusedArtifactAsDiff(artifactPath);
  const recipeScopeLabel = recipeWorkspaceScopeLabel(recipeRunId);
  return (
    <View style={styles.focusedArtifactCard}>
      <View style={styles.workspaceGateHeader}>
        <View style={styles.focusedArtifactTitleBlock}>
          <Text style={styles.focusedArtifactEyebrow}>Focused artifact</Text>
          <Text style={styles.focusedArtifactPath} numberOfLines={2}>
            {artifactPath}
          </Text>
          <Text style={styles.focusedArtifactMeta} numberOfLines={1}>
            {artifactKind} · {recipeRunId ? 'recipe context' : 'decision evidence'}
          </Text>
        </View>
        <WorkspaceAction
          label={isDiff ? 'Open diff' : 'Open'}
          value={isDiff ? 'diff' : 'artifact'}
          primary
          onPress={isDiff ? onOpenDiff : onOpenArtifact}
        />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction label="Files" value="context" onPress={onOpenArtifacts} />
        <WorkspaceAction label="Recipe files" value={recipeScopeLabel} onPress={onOpenRecipe} />
        <WorkspaceAction
          label="Before→After"
          value={comparePairCount > 0 ? String(comparePairCount) : '-'}
          onPress={onOpenCompare}
          disabled={comparePairCount === 0}
        />
        <WorkspaceAction label="Diff" value={isDiff ? 'focused' : 'run'} onPress={onOpenDiff} />
        <WorkspaceAction label="Run detail" value="open" onPress={onOpenRun} />
        <WorkspaceAction
          label="Family"
          value={shortFamilyId(familyId)}
          onPress={onOpenFamily}
          disabled={!familyId}
        />
        <WorkspaceAction
          label="PR"
          value={prNumber ? `#${prNumber}` : '-'}
          onPress={onOpenPR}
          disabled={!prNumber}
        />
        <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
      </ScrollView>
    </View>
  );
}

export function focusedArtifactKindLabel(artifactPath: string): string {
  if (shouldOpenFocusedArtifactAsDiff(artifactPath)) return 'diff';
  const filter = artifactFilterParamForArtifactPath(artifactPath);
  if (filter === 'recipes') return 'recipe file';
  if (filter === 'visual') return 'visual evidence';
  return 'evidence file';
}

export function shouldOpenFocusedArtifactAsDiff(artifactPath: string): boolean {
  return Boolean(diffArtifactCandidate([{ path: artifactPath }]));
}
