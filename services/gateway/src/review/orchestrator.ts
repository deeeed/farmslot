// review/orchestrator.ts — Thin public facade for automated review orchestration (D7).
// Spawns a review runner session on the slot, writes review-feedback.md, feeds findings
// back to the worker for fix passes, and recovers in-flight fix passes across restarts.
export { recoveredFixSignalMatches } from '../tasks/worker-signal-context.js';
export { executeReview, initReview } from './orchestrator/execute.js';
export { undeliveredReviewFixResult } from './orchestrator/fix-completion.js';
export {
  reconcileRecoveredFixPromptDelivery,
  resumeReviewFixPromptDelivery,
} from './orchestrator/fix-prompt-recovery.js';
export {
  recordReviewFixDeliveryBoundary,
  recordReviewFixRunnerSession,
  retryDeferredFixDelivery,
} from './orchestrator/fix-session.js';
export {
  reviewFixHasActivity,
  reviewFixTurnIsActive,
  waitForWorkerSignal,
} from './orchestrator/fix-signals.js';
export {
  blockedFixPassReopened,
  canRecoverReviewFixPass,
  canSettleRecoveredFixContext,
  pipelineReviewSelection,
  requestedReviewEffort,
  reReviewMode,
  resolveRecoveredFixBaseSha,
  resolveReviewEffort,
  resolveReviewMaxRetries,
  resolveReviewRunnerModel,
  reviewSessionForReplay,
  shouldSkipForDisabledReviewConfig,
} from './orchestrator/policy.js';
export { type ReviewRetryDeps } from './orchestrator/retry-deps.js';
export { runReviewRetryLoop } from './orchestrator/retry-loop.js';
export {
  type FixDeliveryRetryResult,
  type ReservedFixPass,
  ReviewFixDeliveryError,
  type ReviewOptions,
  type ReviewResult,
  RunnerOutOfQuotaError,
} from './orchestrator/types.js';
export { relaunchWorkerForFix } from './orchestrator/worker-relaunch.js';
export { handleReviewFsChanged } from './progress.js';
