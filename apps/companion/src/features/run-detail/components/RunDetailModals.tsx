import type {
  EvidenceReviewJudgmentRow,
  EvidenceReviewModel,
} from '@farmslot/adapter-sdk/evidence';

import { RunOutputReportViewer } from '../../../components/RunOutputReportViewer';
import type { TaskAcceptancePanel } from '../../../components/TaskAcceptancePanel';
import type { RunOutputReport } from '../../../hooks/useRunOutputReport';
import {
  ImageAnnotatorModal,
  type ImageAnnotatorModalProps,
} from '../../visual-review/components/ImageAnnotatorModal';

type VisualReviewHandler = React.ComponentProps<typeof TaskAcceptancePanel>['onRecordVisualReview'];

export interface RunDetailModalsProps {
  outputReport: RunOutputReport;
  evidenceModel: EvidenceReviewModel;
  judgmentRows: readonly EvidenceReviewJudgmentRow[];
  onRecordVisualReview?: VisualReviewHandler;
  onOpenEvidence: (criterionId: string, path: string) => void;
  onOpenArtifact: (artifactPath: string) => void;
  annotatorModalProps: ImageAnnotatorModalProps;
}

/** Lazy-mounts Run Detail overlay modals only when open to avoid idle mount overhead. */
export function RunDetailModals({
  outputReport,
  evidenceModel,
  judgmentRows,
  onRecordVisualReview,
  onOpenEvidence,
  onOpenArtifact,
  annotatorModalProps,
}: RunDetailModalsProps) {
  return (
    <>
      {outputReport.document ? (
        <RunOutputReportViewer
          report={outputReport}
          evidenceModel={evidenceModel}
          judgmentRows={judgmentRows}
          onRecordVisualReview={onRecordVisualReview}
          onOpenEvidence={onOpenEvidence}
          onOpenArtifact={onOpenArtifact}
        />
      ) : null}
      {annotatorModalProps.visible ? <ImageAnnotatorModal {...annotatorModalProps} /> : null}
    </>
  );
}
