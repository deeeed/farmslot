export type {
  AppLifecycleCommand,
  AppLifecycleCommandRunner,
  AppLifecyclePlatform,
  AppLifecycleTarget,
  AppLifecycleTargetProvider,
  CreateAppLifecycleAdapterOptions,
} from './adapters/app-lifecycle.js';
export { createAppLifecycleAdapter, createAppLifecycleAdapters } from './adapters/app-lifecycle.js';
export { createStandardCoreAdapters, evaluateAtomicValue } from './adapters/core.js';
export {
  type GestureAction,
  gestureDurationMs,
  gesturePhase,
  gesturePoints,
  gestureSegmentDuration,
  gestureTarget,
  type UiPoint,
} from './adapters/gesture.js';
export type {
  StandardUiAction,
  UiActionTransport,
  UiTransportControl,
  UiTransportResult,
} from './adapters/ui.js';
export {
  createStandardUiAdapters,
  normalizeUiTransportResult,
  STANDARD_UI_ACTIONS,
} from './adapters/ui.js';
export { RECIPE_PENDING_FLOW_FILE } from './core/artifact-destination.js';
export { COMMAND_HELPER_PATH_RULE, commandHelperPaths } from './core/command-helper-paths.js';
export {
  type ResolvedRecipeDependencies,
  resolveRecipeDependencies,
  rootResolutionRef,
  validateRecipeDependencyParams,
} from './core/compose.js';
export { RecipeExecutionError } from './core/failure.js';
export {
  buildRecipeInvocationAncestry,
  buildRecipeInvocationTree,
  type BuildRecipeInvocationTreeInput,
  createRecipeFlowProjection,
  type RecipeFlowProjection,
} from './core/flow.js';
export type { RecipeInvocationDecision, RecipeInvocationRouteIndex } from './core/flow-route.js';
export { createRecipeInvocationRouteIndex, recipeInvocationDecision } from './core/flow-route.js';
export type {
  ProjectRecipeInvocationTimingInput,
  RecipeInvocationTimingProjection,
} from './core/flow-timing.js';
export {
  createRecipeInvocationTimingProjection,
  projectRecipeInvocationTiming,
} from './core/flow-timing.js';
export { extractWorkflowGraph, type WorkflowGraph } from './core/graph.js';
export { redactRecipeParams, validateRecipeRedactedParamValues } from './core/invocation.js';
export { getJsonPathValue } from './core/json.js';
export type {
  LibraryRecipeMatch,
  RecipeLibraryEnv,
  RecipeLibraryLoadOptions,
  RecipeLibraryResolution,
  RecipeRunSelection,
  ResolvedLibraryRecipe,
} from './core/library.js';
export {
  applyTaskLocalInvocationTrust,
  BUILT_IN_RECIPE_PLATFORMS,
  defaultRecipeLibrarySources,
  findLibraryRecipe,
  listRecipeFiles,
  listRecipeLibraryPlatforms,
  loadRecipeLibraries,
  logRecipeLibraryResolution,
  logRecipeLibraryShadows,
  logRecipeLibrarySources,
  parseRecipeLibraryPath,
  personalRecipeLibraryRoot,
  rebindRecipeLibraryPath,
  resolveRecipeLibrarySources,
  resolveRecipeRunSelection,
} from './core/library.js';
export {
  checkRecipeLibraryRequirements,
  digestLibraryAdapter,
  digestRecipeLibrary,
  libraryAdapterFiles,
  listLibraryFiles,
  MAX_LIBRARY_ADAPTER_FILES,
  readRecipeLibraryManifest,
  RECIPE_LIBRARY_DIRECTORIES,
  RECIPE_LIBRARY_MANIFEST_FILE,
  type RecipeLibraryAdapterDeclaration,
  type RecipeLibraryAdapterDetect,
  type RecipeLibraryManifest,
  type RecipeLibraryRequirement,
  type RecipePackageVersions,
  SHARED_RECIPE_SCOPE,
} from './core/library-manifest.js';
export { resolveRecipeParams, resolveRecipeValue } from './core/parameters.js';
export { RecipeResolutionError } from './core/resolution-error.js';
export { createRecipeRunner, defineActionHandler } from './core/runner.js';
export {
  isVisibleWithin,
  parseUiScrollToRequest,
  runUiScrollTo,
  safeViewportFor,
  UI_SCROLL_TO_ERROR_CODES,
  type UiRect,
  type UiScrollGeometry,
  type UiScrollOffset,
  type UiScrollSession,
  type UiScrollSettlement,
  type UiScrollSnapshot,
  UiScrollToError,
  type UiScrollToErrorCode,
  type UiScrollToObservation,
  type UiScrollToRequest,
} from './core/scroll-to.js';
export type {
  RecipeStructuralInventory,
  RecipeStructuralInventoryCounts,
  RecipeStructuralInventoryInput,
} from './core/structural-inventory.js';
export { buildRecipeStructuralInventory } from './core/structural-inventory.js';
export {
  finalizeRecipeSuite,
  type FinalizeRecipeSuiteRequest,
  freezeRecipeSuiteScope,
  type RecipeSuiteFinalizeResult,
  type RecipeSuiteResolutionInput,
  type RecipeSuiteScopeSnapshot,
  type RecipeSuiteVerdictInput,
} from './core/suite.js';
export {
  assertEvidencePath,
  defaultBoundTaskArtifactsDir,
  isSelectableTaskAttemptDir,
  loadBoundTaskClaims,
  resolveBoundTaskDir,
  syncTaskAcceptanceLedger,
  TaskAcceptanceRefusal,
} from './core/task-acceptance.js';
export {
  buildRecipeExecutionPlan,
  enforceRecipeExecutionPlan,
  recipeSourceForRequest,
} from './core/trust.js';
export { RecipeTrustError } from './core/trust-error.js';
export { RECIPE_TRUST_ENV, resolveRecipeTrustInput } from './core/trust-input.js';
export type * from './core/types.js';
export {
  collectProofNodes,
  executedProofIndex,
  potentiallyEligibleProof,
  type ProofDocument,
  type ProofNode,
  type ProofTraceEntry,
  supportedProofRule,
  WAIT_PROOF_RULE,
} from './evidence/assertions.js';
export { deriveRecipeClaims, type DeriveRecipeClaimsInput } from './evidence/claims.js';
export { validateRecordedEvidencePackage } from './evidence/package.js';
export {
  REQUIRED_RECIPE_V1_PACKAGE_FILES,
  resolveRecipePackageRoot,
  resolveRecipePackageRoots,
  type ResolveRecipePackageRootsOptions,
} from './evidence/package-roots.js';
export {
  readRecordedEvidencePackage,
  type RecordedEvidencePackageReadCheck,
  type RecordedEvidencePackageReadIO,
  type RecordedEvidencePackageReadResult,
} from './evidence/read-package.js';
export { publishEvidenceStill } from './evidence/still-format.js';
export { digestFileWithinRoot } from './file-digest.js';
export { createAndroidMirrorVideoRecorder } from './recording/android-mirror.js';
export type { CaptureHelperVideoRecorderOptions } from './recording/capture-helper.js';
export {
  captureHelperSnapshot,
  createCaptureHelperVideoRecorder,
  errorMessage,
  manifestTarget,
} from './recording/capture-helper.js';
export {
  CAPTURE_EVIDENCE_INCOMPLETE,
  CAPTURE_HELPER_STREAM_INTERRUPTED_EXIT,
  CAPTURE_INTERRUPTED,
  type CaptureHelperInterruptionEvent,
  captureHelperStreamStopped,
  hasCaptureInterruptionMeasurements,
  isCaptureInterruptedEntry,
  keptCaptureInterruption,
  loneCaptureInterruption,
  onlyCaptureInterrupted,
  parseCaptureHelperInterruption,
  readRunTraceEntries,
  recordCaptureInterruptionInPackage,
  runCaptureInterruption,
} from './recording/capture-helper-interruption.js';
export type {
  CaptureHelperLockDiagnostic,
  CaptureHelperPreflightOptions,
  CaptureHelperPreflightResult,
} from './recording/capture-helper-preflight.js';
export {
  inspectCaptureLockOnBusy,
  parseCaptureLockMarker,
  parsePsEtimeMs,
  preflightCaptureHelper,
  resolveCaptureHelperPaths,
} from './recording/capture-helper-preflight.js';
export { readCaptureHelperTiming } from './recording/capture-helper-timing.js';
export type { CdpVideoRecorderOptions } from './recording/cdp-video-recorder.js';
export { createCdpVideoRecorder } from './recording/cdp-video-recorder.js';
export {
  createRecordingTimeline,
  optionalVideoTiming,
  probeVideoTiming,
  writeRecordingTimeline,
} from './recording/timeline.js';
export type {
  SourceWitnessFallback,
  SourceWitnessMeasurement,
  SourceWitnessPhase,
} from './runtime/source-witness.js';
export {
  currentSourceWitness,
  preparedMetadataValue,
  preparedSourceValue,
  preparedSourceValueAsync,
  PreparedSourceWitness,
  sourceGitRoot,
  sourceWitnessExclusions,
  sourceWitnessReuseActive,
  sourceWitnessSupportsOutputs,
  sourceWitnessTotals,
  withoutPreparedSourceWitness,
  withPreparedSourceWitness,
} from './runtime/source-witness.js';
export { RECIPE_RUNNER_VERSION } from './version.js';
export type {
  RecipeFlowProgress,
  RecipeFlowUpdate,
  RecipeInvocationAncestry,
  RecipeInvocationBreadcrumb,
  RecipeInvocationNode,
  RecipeInvocationTree,
  RecipeResolutionDependency,
  RecipeResolutionDocument,
  RecipeResolutionEdge,
} from '@farmslot/protocol';
