// core/config.ts — Slot/pool/project config loading barrel
// TypeScript port of lib/slot-common.sh: resolve_slot, load_slot_vars, load_project_config, get_project_field

export { ORCHESTRATOR_TASK_DIR } from '@farmslot/protocol/node/farm-layout';
// The pool-file filter every loader shares with the reverse lookup.
export {
  assertIsolationClassFloor,
  parseIsolationPolicies,
  parseIsolationPolicy,
} from './config/isolation-policy.js';
export { normalizeRawProjectPrepare } from './config/normalize-prepare.js';
export {
  isMissingProjectConfigError,
  currentPoolDir as poolDirectory,
  currentProjectsDir as projectsDirectory,
  reportedFarmPaths,
  resolveRemoteRepo,
  setNodeFarmPathsLookup,
} from './config/paths.js';
export {
  loadMachinePool,
  loadMachinePoolFile,
  loadMachineSlots,
  readSlotPools,
  resolveSlot,
  resolveSlotByRepo,
} from './config/pool-loader.js';
export type {
  RawPoolJson,
  RawPoolSlot,
  ResolvedSlot,
  SlotPools,
  SlotVars,
  TaskPaths,
} from './config/pool-types.js';
export {
  effectiveSlotMode,
  isHttpFetchForbiddenPort,
  isLocalForHostname,
  localPoolEnv,
  normalizeLocalName,
  normalizeRawMachineDispatch,
  normalizeRawReviewWorkspaces,
  slotOverridesProblems,
  validateMachineEnv,
} from './config/pool-validation.js';
export { normalizeRawHostPressureAdmission } from './config/posture-and-pressure.js';
export {
  EVAL_TASK_FLOW,
  getOrchestratorTaskRoot,
  getProjectField,
  getProjectFieldRaw,
  isMockModeProject,
  normalizeSlotTaskRel,
  projectTaskRoots,
  resolveProjectRuntimeDirName,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
} from './config/project-fields.js';
export {
  invalidateProjectVarsCache,
  loadProjectVars,
  resolveProjectRuntimeDir,
} from './config/project-loader.js';
export {
  normalizeRawProjectAutoRecovery,
  normalizeRawProjectBacklog,
  normalizeRawProjectDebrief,
  normalizeRawProjectRoadmap,
  normalizeRawSlotSelection,
} from './config/project-normalizers.js';
export type {
  RawRuntimeCapabilityActionRef,
  RawSlotActionDefinition,
} from './config/project-runtime-types.js';
export type { ProjectVars, RawProjectJson } from './config/project-types.js';
export { normalizeRawRuntimeCapabilities } from './config/runtime-capabilities-normalize.js';
export { validateRuntimeCapabilitiesConfig } from './config/runtime-capabilities-validate.js';
export {
  normalizeSlotSharedResources,
  parseSharedResource,
  validatePoolSharedResources,
} from './config/shared-resources.js';
export { loadSlotVars, resolveTaskPaths } from './config/slot-vars-loader.js';
export {
  normalizeRawStaticReview,
  staticReviewSupportPlaceholdersAllowed,
  validateStaticReviewSupport,
} from './config/static-review.js';
export {
  validateCommandEnvConfig,
  validateExecutionTemplatesConfig,
  validateRequiredSkillsConfig,
} from './config/validate-execution-templates.js';
export { validatePrepareConfig } from './config/validate-prepare.js';
export {
  validateAutoRecoveryConfig,
  validateBacklogConfig,
  validateEvalHarnessesConfig,
  validatePublicationReviewConfig,
  validateReviewConfig,
  validateRoadmapConfig,
  validateScriptedConfig,
} from './config/validate-review-and-flows.js';
export { farmslotRoot } from './repo-root.js';
export { isIgnoredPoolFile } from '@farmslot/protocol/node/slot-by-repo';
