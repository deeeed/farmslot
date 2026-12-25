// run-store.ts — In-memory Run cache + JSON file persistence
// Public facade over services/gateway/src/runs/store/*

export {
  forgetArchivedRuns,
  getAllRunsWithArchived,
  getArchivedRuns,
  getCachedRunWithArchived,
  getRunWithArchived,
  runRecordAbsent,
} from './store/archive-cache.js';
export { purgeArchivedEvalRuns } from './store/archive-purge.js';
export { buildRunRecord, createRun } from './store/build-run.js';
export {
  backfillLegacySafetyTier,
  normalizeRunClassification,
  prRelinked,
  prSettlementCleared,
  resolveRunLane,
  SAFETY_TIER_EPOCH_ISO,
} from './store/classification.js';
export { cleanupRuns } from './store/cleanup.js';
export {
  archiveRun,
  assertRunArchivable,
  blockedRunOwnsSlot,
  deleteArchivedRun,
  deleteRun,
} from './store/eviction.js';
export { isSyntheticLeak } from './store/leak-detection.js';
export { loadAllRuns } from './store/loader.js';
export {
  clearRunActiveTaskFile,
  recordAdoptedTmuxWorker,
  releaseUnsentNativeReservationContext,
  timeRunSlotRelease,
  updateRun,
  updateRunAgentContexts,
  updateRunDurably,
  updateRunStep,
} from './store/mutations.js';
export { normalizePersistedRun } from './store/normalize.js';
export {
  ensureSessionArchiveDir,
  runRecordPath,
  runsDirectory,
  runSessionArchiveDir,
  runTaskDirectories,
  SESSION_ARCHIVES_DIRNAME,
  shouldUseIsolatedRunsDir,
} from './store/paths.js';
export {
  discardUndurableRun,
  persistRunNow,
  quarantineLeakedRun,
  runAsRecorded,
} from './store/persistence.js';
export { listRuns, listRunsForSlotHistory, listRunTags } from './store/queries.js';
export {
  commitRunBeforeAttemptAttestation,
  commitRunClaimOverride,
  commitRunReviewBudgetExtension,
  commitRunVisualJudgment,
} from './store/receipts.js';
export {
  claimReviewWorkspaceTransfer,
  commitRunGraphAttachment,
  commitRunPublication,
  commitRunTaskDebrief,
  recordParkedRunCommits,
  recordRetainedArtifactBackfill,
  recordRunReleasedCheckout,
  recordRunStorageArchive,
  returnReviewWorkspaceTransfer,
  updateQaFollowUp,
  updateReviewPublication,
} from './store/retained-mutations.js';
export {
  getAllRuns,
  getCorrelationRuns,
  getLiveRunsByIds,
  getNativeRunsForSlot,
  getRun,
  readDecisionHistory,
} from './store/state.js';
export {
  hasTaskAdmissions,
  isTaskDirectoryAdmitting,
  withTaskAdmission,
} from './store/task-admission.js';
export type {
  ListRunsFilter,
  RunPublicationMutation,
  RunRecordBuildOptions,
  RunRecordOptions,
  SlotRunHistoryFilter,
} from './store/types.js';
export { fallbackProfileSwitchAuthorization } from './store/types.js';
