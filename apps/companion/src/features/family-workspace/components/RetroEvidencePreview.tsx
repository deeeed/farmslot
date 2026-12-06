import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  type FamilyObservabilityArtifact,
  type FamilyObservabilityRunSummary,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactManifestEntry,
  artifactUrl,
  classifyArtifact,
  groupVisualArtifactPairs,
} from '../../../lib/artifact-url';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { familyArtifactFromManifest } from './family-workspace-helpers';
import { FamilyArtifactPreviewStrip, type PreviewStripItem } from './FamilyArtifactPreviewStrip';
import { RetroAction } from './FamilyWorkspacePrimitives';

export interface RetroEvidencePreviewProps {
  run: FamilyObservabilityRunSummary;
  artifacts: ArtifactManifestEntry[];
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenArtifacts: () => void;
}

export const RetroEvidencePreview = React.memo(function RetroEvidencePreview({
  run,
  artifacts,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenVisual,
  onOpenDocument,
  onOpenDiffArtifact,
  onOpenArtifact,
  onOpenArtifacts,
}: RetroEvidencePreviewProps) {
  const visualArtifacts = artifacts.filter((artifact) =>
    ['image', 'video'].includes(classifyArtifact(artifact)),
  );
  const visualPairSummary = groupVisualArtifactPairs(artifacts, (artifact) =>
    artifactUrl(gatewayUrl, run.runId, artifact.path),
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  const previewArtifacts = (visualArtifacts.length ? visualArtifacts : artifacts).slice(0, 3);
  const hiddenCount = Math.max(0, artifacts.length - previewArtifacts.length);

  const stripItems: PreviewStripItem[] = previewArtifacts.map((artifact) => ({
    key: `${run.runId}:${artifact.path}`,
    url: artifactUrl(gatewayUrl, run.runId, artifact.path),
    path: artifact.path,
    artifact: familyArtifactFromManifest(run, artifact),
    classifyTarget: artifact,
  }));

  return (
    <View style={styles.retroEvidencePreview}>
      <View style={styles.retroEvidencePreviewHeader}>
        <Text style={styles.retroEvidencePreviewTitle}>Retro evidence</Text>
        <Pressable onPress={onOpenArtifacts}>
          <Text style={styles.retroEvidencePreviewOpen}>Open files</Text>
        </Pressable>
      </View>
      {primaryVisualPair ? (
        <BeforeAfterPreview
          pair={primaryVisualPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={onOpenArtifact}
          title="Retro before → after"
          hint="Tap to inspect"
          imageHeight={74}
        />
      ) : null}
      <FamilyArtifactPreviewStrip
        items={stripItems}
        artifactAuthHeaders={artifactAuthHeaders}
        onOpenVisual={onOpenVisual}
        onOpenDocument={onOpenDocument}
        onOpenDiffArtifact={onOpenDiffArtifact}
        onOpenArtifact={onOpenArtifact}
      />
      {hiddenCount > 0 ? (
        <Pressable style={styles.focusEvidenceMoreButton} onPress={onOpenArtifacts}>
          <Text style={styles.focusEvidenceMoreText}>+{hiddenCount} more evidence artifacts</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

export interface RetroActionBarProps {
  run: FamilyObservabilityRunSummary;
  resolved: boolean;
  artifactCount: number;
  disableEvidenceWhenEmpty?: boolean;
  comparePairCount: number;
  recipeValue: string;
  recipeAvailable?: boolean;
  diffValue: string;
  onOpenDecision: () => void;
  onOpenRun?: () => void;
  onOpenEvidence: () => void;
  onOpenCompare: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenPR: () => void;
  onOpenSlot: () => void;
  onOpenTerminal: () => void;
}

export const RetroActionBar = React.memo(function RetroActionBar({
  run,
  resolved,
  artifactCount,
  disableEvidenceWhenEmpty,
  comparePairCount,
  recipeValue,
  recipeAvailable,
  diffValue,
  onOpenDecision,
  onOpenRun,
  onOpenEvidence,
  onOpenCompare,
  onOpenRecipe,
  onOpenDiff,
  onOpenPR,
  onOpenSlot,
  onOpenTerminal,
}: RetroActionBarProps) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.retroActionRow}
    >
      <RetroAction
        label="Retro gate"
        value={resolved ? 'recorded' : 'pending'}
        primary
        onPress={onOpenDecision}
      />
      {onOpenRun ? <RetroAction label="Run detail" value="open" onPress={onOpenRun} /> : null}
      <RetroAction
        label="Evidence files"
        value={String(artifactCount)}
        onPress={onOpenEvidence}
        disabled={disableEvidenceWhenEmpty && artifactCount === 0}
      />
      <RetroAction
        label="Before→After"
        value={String(comparePairCount)}
        onPress={onOpenCompare}
        disabled={comparePairCount === 0}
      />
      <RetroAction
        label="Recipe files"
        value={recipeValue}
        onPress={onOpenRecipe}
        disabled={recipeAvailable === false}
      />
      <RetroAction
        label="Diff view"
        value={diffValue}
        onPress={onOpenDiff}
        disabled={diffValue === '-'}
      />
      {run.prNumber ? (
        <RetroAction label="PR" value={`#${run.prNumber}`} onPress={onOpenPR} />
      ) : null}
      {run.slotId ? (
        <>
          <RetroAction label="Slot" value={run.slotId} onPress={onOpenSlot} />
          <RetroAction label="Terminal" value="live" onPress={onOpenTerminal} />
        </>
      ) : null}
    </ScrollView>
  );
});
