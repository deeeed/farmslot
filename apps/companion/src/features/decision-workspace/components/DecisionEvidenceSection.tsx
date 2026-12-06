import React from 'react';
import { type LayoutChangeEvent, Text, View } from 'react-native';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';

import { EvidenceReviewWorkspace } from '../../../components/EvidenceReviewWorkspace';
import { type useHumanGateGuard } from '../../../hooks/useHumanGateGuard';
import { type useRunAcceptance } from '../../../hooks/useRunAcceptance';
import { type ArtifactManifestEntry, type VisualArtifactPair } from '../../../lib/artifact-url';
import { baseStyles } from '../../../lib/theme';
import { type useEvidenceAnnotator } from '../../visual-review/use-evidence-annotator';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

type HumanGateGuardResult = ReturnType<typeof useHumanGateGuard>;
type RunAcceptanceResult = ReturnType<typeof useRunAcceptance>;
type OpenAnnotator = ReturnType<typeof useEvidenceAnnotator>['openAnnotator'];

export interface DecisionEvidenceSectionProps {
  runId: string;
  gatewayUrl: string;
  artifacts: ArtifactManifestEntry[];
  pairs: VisualArtifactPair[];
  authHeaders: Record<string, string>;
  actionsCurrent: boolean;
  canRetryTaskProgress: boolean;
  humanGate: HumanGateGuardResult;
  outputAcceptance: RunAcceptanceResult;
  evidenceAcceptance: RunAcceptanceResult | null;
  loadingDocument: string | null;
  onFocusClaim: (offset: number) => void;
  onOpenRecordedEvidence: (model: EvidenceReviewModel, path: string) => void;
  onOpenVisual: (uri: string) => void;
  onAnnotateVisual: OpenAnnotator;
  onOpenDocument: (artifact: ArtifactManifestEntry) => void;
  onOpenDiff: (path: string, replace?: boolean) => void;
  onOpenArtifactWorkspace: (artifact: ArtifactManifestEntry) => void;
  onLayoutEvidence: (event: LayoutChangeEvent) => void;
}

export const DecisionEvidenceSection = React.memo(function DecisionEvidenceSection({
  runId,
  gatewayUrl,
  artifacts,
  pairs,
  authHeaders,
  actionsCurrent,
  canRetryTaskProgress,
  humanGate,
  outputAcceptance,
  evidenceAcceptance,
  loadingDocument,
  onFocusClaim,
  onOpenRecordedEvidence,
  onOpenVisual,
  onAnnotateVisual,
  onOpenDocument,
  onOpenDiff,
  onOpenArtifactWorkspace,
  onLayoutEvidence,
}: DecisionEvidenceSectionProps) {
  return (
    <View
      testID="companion-decision-section-evidence"
      style={styles.section}
      onLayout={onLayoutEvidence}
    >
      <Text style={styles.sectionTitle}>Evidence</Text>
      <EvidenceReviewWorkspace
        loading={evidenceAcceptance?.evidenceLoading}
        error={evidenceAcceptance?.evidenceError}
        retry={canRetryTaskProgress ? evidenceAcceptance?.retry : undefined}
        runId={runId}
        gatewayUrl={gatewayUrl}
        artifacts={artifacts}
        pairs={pairs}
        evidenceModel={humanGate?.acceptance.evidenceModel ?? outputAcceptance.evidenceModel}
        reviewer={humanGate?.acceptance.reviewer ?? outputAcceptance.reviewer}
        onRecordVisualReview={
          actionsCurrent && (humanGate?.acceptance ?? outputAcceptance).commandsReady
            ? (humanGate?.acceptance.recordVisualReview ?? outputAcceptance.recordVisualReview)
            : undefined
        }
        onFocusClaim={onFocusClaim}
        onOpenRecordedEvidence={onOpenRecordedEvidence}
        authHeaders={authHeaders}
        onOpenVisual={onOpenVisual}
        onAnnotateVisual={onAnnotateVisual}
        onOpenDocument={onOpenDocument}
        onOpenDiff={onOpenDiff}
        onOpenArtifactWorkspace={onOpenArtifactWorkspace}
      />
      {loadingDocument ? (
        <Text style={baseStyles.textMuted}>Loading {loadingDocument}...</Text>
      ) : null}
    </View>
  );
});
