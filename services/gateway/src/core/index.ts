// core/index.ts — Barrel export for core module

export type {
  ActiveRunSelectionOptions,
  ActiveRunSelectionResult,
  AmbiguityPolicy,
  MissingPointerPolicy,
} from './active-run-selection.js';
export {
  selectSingleActiveRunForSlot,
  SKIP_ACTIVE_RUN_SELECTION,
  sortActiveRunsNewestFirst,
} from './active-run-selection.js';
export type {
  ProjectVars,
  RawPoolJson,
  RawPoolSlot,
  RawProjectJson,
  ResolvedSlot,
  SlotVars,
  TaskPaths,
} from './config.js';
export {
  farmslotRoot,
  getOrchestratorTaskRoot,
  getProjectField,
  getProjectFieldRaw,
  isIgnoredPoolFile,
  isMissingProjectConfigError,
  isMockModeProject,
  loadProjectVars,
  loadSlotVars,
  poolDirectory,
  projectsDirectory,
  resolveProjectRuntimeDirName,
  resolveProjectTaskDirName,
  resolveRemoteRepo,
  resolveSlot,
  resolveTaskPaths,
} from './config.js';
export type { ExecOnSlotOptions, ExecOptions, ExecResult } from './exec.js';
export {
  execArgvOnSlot,
  execFileArgv,
  execLocal,
  execOnSlot,
  isLocal,
  slotFilesReadInProcess,
} from './exec.js';
export { farmCacheFile } from './farm-cache.js';
export { farmNodeCommand, farmNodeResolveSnippet } from './farm-node.js';
export {
  expandDispatchCmd,
  expandHook,
  expandPlatformField,
  expandRecycleCmd,
  expandTemplate,
  renderFixtureTemplate,
} from './hooks.js';
export { executionNodeMatchesSlot } from './locality.js';
export { GatewayMethodError } from './method-error.js';
export { isPathInside } from './path.js';
export {
  applyProjectCommandEnv,
  buildMachineEnvPrefix,
  buildProjectCommandEnvPrefix,
  withMachineEnv,
  withProjectMachineEnv,
} from './project-env.js';
export { loadPromptTemplate } from './prompt-templates.js';
export type { LatestValidRecipeRunPointer } from './recipe-artifacts.js';
export { inferArtifactPurpose, sanitizeLatestValidRecipeRunPointer } from './recipe-artifacts.js';
export type { SlotLocality, SlotStatResult } from './slot-io.js';
export {
  slotCopyDir,
  slotCopyFile,
  slotDeletePath,
  slotFileExists,
  slotListDir,
  slotMkdir,
  slotReadFile,
  slotReadFileBuffer,
  slotStat,
  slotWatchFile,
  slotWriteFile,
  slotWriteFileBuffer,
  slotWriteFiles,
} from './slot-io.js';
export type {
  FarmStatusFile,
  FarmStatusSlotRow,
  FarmStatusSlotUpdate,
  RunCleanupIntent,
} from './state.js';
export {
  claimSlotStatusIf,
  currentReleaseGatewayInstance,
  markRunSlotHeld,
  markSlotBusy,
  markSlotHeld,
  markSlotStatusIf,
  nextSlotEpoch,
  ownsRunSlotCleanup,
  ownsRunTaskWrite,
  readSlotField,
  readSlotRow,
  readSlotRunIds,
  resetSlot,
  resetSlotIf,
  rewriteStatusFile,
  RUN_CLEANUP_TOKEN_PREFIX,
  runCleanupToken,
  runCleanupTokenIntent,
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASE_GATEWAY_INSTANCE,
  SLOT_RELEASING_SINCE,
  slotOwnershipReleaseFields,
  slotReleasingFenceFields,
  slotRowField,
  snapshotSlotFields,
  transitionSlotStatus,
  updateSlotStatus,
  updateSlotStatusIf,
} from './state.js';
