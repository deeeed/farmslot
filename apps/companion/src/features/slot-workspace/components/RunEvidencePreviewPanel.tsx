import { Pressable, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import type {
  ArtifactHttpHeaders,
  ArtifactManifestEntry,
  VisualArtifactPair,
} from '../../../lib/artifact-url';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { ArtifactPreviewTile } from './SlotWorkspacePrimitives';

export interface RunEvidencePreviewPanelProps {
  artifactCount: number;
  artifacts: ArtifactManifestEntry[];
  primaryPair: VisualArtifactPair | null;
  runId: string;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenArtifacts: () => void;
  onOpenArtifact: (artifactPath: string) => void;
}

export function RunEvidencePreviewPanel({
  artifactCount,
  artifacts,
  primaryPair,
  runId,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenArtifacts,
  onOpenArtifact,
}: RunEvidencePreviewPanelProps) {
  return (
    <View style={styles.runEvidencePanel}>
      <View style={styles.workspaceGateHeader}>
        <View>
          <Text style={styles.recipeEvidenceTitle}>Run evidence</Text>
          <Text style={styles.recipeEvidenceMeta}>
            {artifactCount} artifact{artifactCount === 1 ? '' : 's'} from review/ready context
          </Text>
        </View>
        <Pressable style={styles.runEvidenceOpenButton} onPress={onOpenArtifacts}>
          <Text style={styles.runEvidenceOpenText}>Evidence files</Text>
        </Pressable>
      </View>
      {primaryPair ? (
        <BeforeAfterPreview
          pair={primaryPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={onOpenArtifact}
          title="Before → After difference"
          hint="Tap a side to inspect"
          imageHeight={74}
        />
      ) : null}
      {artifacts.length > 0 ? (
        <View style={styles.recipePreviewStrip}>
          {artifacts.map((artifact) => (
            <ArtifactPreviewTile
              key={artifact.path}
              artifact={artifact}
              runId={runId}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
              onPress={() => onOpenArtifact(artifact.path)}
            />
          ))}
        </View>
      ) : (
        <Text style={styles.runEvidenceEmptyText}>
          No manifest preview was found. Open evidence files for reports, logs, and diffs.
        </Text>
      )}
    </View>
  );
}
