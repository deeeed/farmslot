import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  type FamilyObservabilityArtifact,
  type FamilyObservabilityRunSummary,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { classifyArtifact, groupVisualArtifactPairs } from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { familyArtifactUrl } from './family-workspace-helpers';
import { FamilyArtifactPreviewStrip, type PreviewStripItem } from './FamilyArtifactPreviewStrip';

const EvidenceDocumentChipRow = React.memo(function EvidenceDocumentChipRow({
  artifacts,
  onOpenDocument,
  onOpenDiffArtifact,
}: {
  artifacts: FamilyObservabilityArtifact[];
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
}) {
  if (artifacts.length === 0) return null;
  return (
    <View style={styles.focusEvidenceDocRow}>
      {artifacts.map((artifact) => {
        const isDiffArtifact = diffArtifactCandidate([artifact])?.path === artifact.path;
        return (
          <Pressable
            key={`doc:${artifact.runId}:${artifact.path}`}
            style={styles.focusEvidenceDocChip}
            onPress={() =>
              isDiffArtifact ? onOpenDiffArtifact(artifact) : onOpenDocument(artifact)
            }
          >
            <Text style={styles.focusEvidenceDocChipText} numberOfLines={1}>
              {isDiffArtifact ? 'Diff' : (artifact.path.split('/').pop() ?? artifact.path)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

export interface FocusedRunEvidencePreviewProps {
  run: FamilyObservabilityRunSummary;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  onOpenArtifacts: () => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
}

export const FocusedRunEvidencePreview = React.memo(function FocusedRunEvidencePreview({
  run,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenArtifacts,
  onOpenArtifact,
  onOpenVisual,
  onOpenDocument,
  onOpenDiffArtifact,
}: FocusedRunEvidencePreviewProps) {
  const visualArtifacts = run.artifacts
    .filter((artifact) => ['image', 'video'].includes(classifyArtifact(artifact)))
    .slice(0, 4);
  const previewArtifacts = visualArtifacts.length > 0 ? visualArtifacts : run.artifacts.slice(0, 4);
  const documentArtifacts = run.artifacts
    .filter((artifact) => classifyArtifact(artifact) === 'document')
    .slice(0, 3);
  const diffArtifact = run.artifacts.find(
    (artifact) => diffArtifactCandidate([artifact])?.path === artifact.path,
  );
  const visualPairSummary = groupVisualArtifactPairs(run.artifacts, (artifact) =>
    familyArtifactUrl(gatewayUrl, artifact),
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  const hiddenCount = Math.max(0, run.artifacts.length - previewArtifacts.length);

  const stripItems: PreviewStripItem[] = previewArtifacts.map((artifact) => ({
    key: `${artifact.runId}:${artifact.path}`,
    url: familyArtifactUrl(gatewayUrl, artifact),
    path: artifact.path,
    artifact,
  }));

  return (
    <View style={styles.focusEvidenceBox}>
      <View style={styles.focusEvidenceHeader}>
        <View style={styles.focusEvidenceTitleBlock}>
          <Text style={styles.focusEvidenceTitle}>Run evidence</Text>
          <Text style={styles.focusEvidenceMeta} numberOfLines={1}>
            {run.artifacts.length} artifact
            {run.artifacts.length === 1 ? '' : 's'}
            {visualArtifacts.length ? ` · ${visualArtifacts.length} visual` : ''}
            {visualPairSummary.pairs.length
              ? ` · ${visualPairSummary.pairs.length} before→after pair${
                  visualPairSummary.pairs.length === 1 ? '' : 's'
                }`
              : ''}
            {diffArtifact ? ' · diff available' : ''}
          </Text>
        </View>
        <Pressable style={styles.focusEvidenceOpenButton} onPress={onOpenArtifacts}>
          <Text style={styles.focusEvidenceOpenText}>Evidence files</Text>
        </Pressable>
      </View>
      {primaryVisualPair ? (
        <BeforeAfterPreview
          pair={primaryVisualPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={onOpenArtifact}
          title="Run before → after"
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
      <EvidenceDocumentChipRow
        artifacts={documentArtifacts}
        onOpenDocument={onOpenDocument}
        onOpenDiffArtifact={onOpenDiffArtifact}
      />
      {hiddenCount > 0 ? (
        <Pressable style={styles.focusEvidenceMoreButton} onPress={onOpenArtifacts}>
          <Text style={styles.focusEvidenceMoreText}>+{hiddenCount} more artifacts</Text>
        </Pressable>
      ) : null}
    </View>
  );
});
