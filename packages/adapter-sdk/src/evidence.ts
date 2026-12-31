/** The shared package-validation surface used by CLI, gateway and both review clients. */
export {
  confineEvidenceClipTime,
  evidenceClaimHeading,
  type EvidenceClipConfinement,
  evidenceClipIndex,
  evidenceClipPlayFromSec,
  type EvidenceClipWindow,
  evidenceClipWindow,
  evidenceInlineClipForRow,
} from './evidence-clip-window.js';
export {
  evidenceRecordingRevision,
  type EvidenceReviewerTimeline,
  evidenceReviewerTimeline,
  type EvidenceReviewerTimelineRow,
  restoreRecordingTimeMs,
} from './evidence-recording-rows.js';
export type {
  BuildEvidenceReviewBundleOptions,
  EvidencePreparedMedia,
  EvidenceReviewCasePlan,
  EvidenceReviewGatePackage,
  EvidenceScrubber,
} from './evidence-review-bundle.js';
export {
  buildEvidenceReviewBundle,
  evidenceReviewStillPaths,
  planEvidenceReviewCases,
} from './evidence-review-bundle.js';
export type {
  EvidenceReviewComparisonViewRow,
  EvidenceRowLayout,
} from './evidence-review-layout.js';
export { evidenceFallbackMedia, evidenceRowLayout } from './evidence-review-layout.js';
export type {
  EvidenceReviewArtifact,
  EvidenceReviewClaim,
  EvidenceReviewClaimDisplay,
  EvidenceReviewClaimMedia,
  EvidenceReviewClaimOffers,
  EvidenceReviewClip,
  EvidenceReviewComparisonFilter,
  EvidenceReviewComparisonMedia,
  EvidenceReviewComparisonRow,
  EvidenceReviewComparisonTransform,
  EvidenceReviewContext,
  EvidenceReviewGateSnapshot,
  EvidenceReviewInput,
  EvidenceReviewJudgmentRow,
  EvidenceReviewMediaRecording,
  EvidenceReviewMediaType,
  EvidenceReviewModel,
  EvidenceReviewOccurrence,
  EvidenceReviewPlaybackEffect,
  EvidenceReviewProofKind,
  EvidenceReviewRecording,
  EvidenceReviewRecordingInput,
  EvidenceReviewRecordingSelection,
  EvidenceReviewScreenshot,
  EvidenceReviewSelection,
  EvidenceReviewTiming,
} from './evidence-review-model.js';
export { createEvidenceReviewModel, runEvidencePending } from './evidence-review-model.js';
export type {
  EvidenceReviewReport,
  RecordingEvidenceReadRequest,
} from './evidence-review-source.js';
export { loadRecordingEvidenceReview, readEvidenceReviewReport } from './evidence-review-source.js';
export type { EvidenceReviewIssue, EvidenceReviewPackageStatus } from './evidence-review-status.js';
export type { EvidenceReviewTimelineGroup } from './evidence-review-timeline.js';
export { formatEvidenceReviewVideoTime } from './evidence-review-timeline.js';
export type { EvidenceReviewTocEntry, ProofStepGroup } from './evidence-review-toc.js';
export {
  adjacentEvidenceReviewClaim,
  evidenceReviewToc,
  OTHER_PROOF_STEPS,
  proofStepGroups,
} from './evidence-review-toc.js';
export type {
  EvidenceReviewPendingFlow,
  RunEvidenceFlow,
  RunEvidenceFlowDecision,
  RunEvidenceFlowNode,
  RunEvidenceFlowOccurrence,
  RunEvidenceFlowStatus,
  RunEvidenceInvocationTiming,
} from './run-evidence-flow.js';
export type { RunEvidenceVideoStep } from './run-evidence-video-steps.js';
export type {
  RunEvidenceCriterion,
  RunEvidenceCue,
  RunEvidenceFile,
  RunEvidenceStep,
  RunEvidenceStepGroup,
  RunEvidenceVideo,
  RunEvidenceView,
  RunEvidenceViewRun,
} from './run-evidence-view.js';
export { RUN_EVIDENCE_VIEW_VERSION, runEvidenceView } from './run-evidence-view.js';
export type { ScreenshotCaption } from './screenshot-captions.js';
export {
  screenshotCaption,
  screenshotCaptionDetail,
  screenshotCaptionReader,
  withoutAgentPreviews,
} from './screenshot-captions.js';
export type { RecipeValidationResult, RecordedEvidencePackageInput } from '@farmslot/protocol';
export type { RecordedClaimSource } from '@farmslot/recipe-runner/evidence';
export {
  deriveReviewedRecipeClaims,
  recordedClaimSources,
  selectedRecipeClaims,
  validateRecordedEvidencePackage,
} from '@farmslot/recipe-runner/evidence';
