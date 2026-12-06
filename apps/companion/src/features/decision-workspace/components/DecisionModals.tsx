import React from 'react';

import { DocumentViewer } from '../../../components/DocumentViewer';
import { MediaViewer, type MediaViewerItem } from '../../../components/MediaViewer';
import { RunOutputReportViewer } from '../../../components/RunOutputReportViewer';
import { type useRunAcceptance } from '../../../hooks/useRunAcceptance';
import { type useRunOutputReport } from '../../../hooks/useRunOutputReport';
import { type DecisionDocumentContent } from '../../../lib/decision-evidence-media';
import {
  ImageAnnotatorModal,
  type useEvidenceAnnotator,
} from '../../visual-review/use-evidence-annotator';

type RunAcceptanceResult = ReturnType<typeof useRunAcceptance>;
type RunOutputReportResult = ReturnType<typeof useRunOutputReport>;
type EvidenceAnnotatorResult = ReturnType<typeof useEvidenceAnnotator>;

export interface DecisionModalsProps {
  isFocused: boolean;
  sourceRunId: string | null;
  actionsCurrent: boolean;
  artifactAuthHeaders: Record<string, string>;
  viewerUri: string | null;
  viewerItems: MediaViewerItem[];
  viewerIndex: number;
  canShowViewer: boolean;
  onCloseViewer: () => void;
  annotator: EvidenceAnnotatorResult;
  documentViewer: DecisionDocumentContent | null;
  onCloseDocumentViewer: () => void;
  outputReport: RunOutputReportResult;
  outputAcceptance: RunAcceptanceResult;
  onOpenOutputReportEvidence: (criterionId: string, path: string) => void;
  onOpenOutputReportArtifact: (path: string) => void;
}

export const DecisionModals = React.memo(function DecisionModals({
  isFocused,
  sourceRunId,
  actionsCurrent,
  artifactAuthHeaders,
  viewerUri,
  viewerItems,
  viewerIndex,
  canShowViewer,
  onCloseViewer,
  annotator,
  documentViewer,
  onCloseDocumentViewer,
  outputReport,
  outputAcceptance,
  onOpenOutputReportEvidence,
  onOpenOutputReportArtifact,
}: DecisionModalsProps) {
  return (
    <>
      <MediaViewer
        testID="companion-artifact-media-viewer"
        visible={isFocused && canShowViewer}
        uri={viewerUri}
        items={viewerItems}
        authHeaders={artifactAuthHeaders}
        initialIndex={Math.max(0, viewerIndex)}
        onClose={onCloseViewer}
        {...annotator.mediaViewerActions(onCloseViewer)}
      />
      <ImageAnnotatorModal {...annotator.modalProps} />
      <DocumentViewer
        visible={isFocused && Boolean(documentViewer)}
        sharedArtifact={documentViewer?.sharedArtifact}
        title={documentViewer?.title ?? ''}
        body={documentViewer?.body ?? ''}
        onClose={onCloseDocumentViewer}
      />
      <RunOutputReportViewer
        report={outputReport}
        visible={isFocused && Boolean(sourceRunId)}
        evidenceModel={outputAcceptance.evidenceModel}
        judgmentRows={outputAcceptance.evidenceModel?.judgmentRows(outputAcceptance.reviewer) ?? []}
        onRecordVisualReview={
          actionsCurrent && outputAcceptance.commandsReady
            ? outputAcceptance.recordVisualReview
            : undefined
        }
        onOpenEvidence={onOpenOutputReportEvidence}
        onOpenArtifact={onOpenOutputReportArtifact}
      />
    </>
  );
});
