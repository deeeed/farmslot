/**
 * Human-gate resource-posture choices for Companion (ADR-054, deliverable 8).
 *
 * Shared pure domain models, preview projection, guards, and request-scoped
 * state transitions live in `@farmslot/protocol/run-posture`.
 */
export {
  canResolveWithPostureChoice,
  gateChoiceHelp,
  gateChoiceLabel,
  initialRunPostureGateState,
  observePostureTransition,
  postureApplyAlert,
  type PostureChoiceAvailability,
  postureChoiceForResolve,
  postureChoiceHonored,
  postureChoicesApply,
  postureChoiceWithheldReason,
  postureGateKey,
  postureGatePreviewLines,
  postureGatePreviewSummary,
  postureResolveBlock,
  postureResolveBlockReason,
  type PostureTransitionObservation,
  RUN_POSTURE_GATE_CHOICES,
  runPostureGateApplied,
  type RunPostureGateBlock,
  type RunPostureGateBlockKind,
  runPostureGateForContext,
  runPostureGatePreviewFailed,
  type RunPostureGatePreviewLine,
  runPostureGatePreviewLoaded,
  runPostureGateResponseApplies,
  runPostureGateSelect,
  type RunPostureGateState,
} from '@farmslot/protocol/run-posture';
