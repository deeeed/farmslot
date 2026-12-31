export type { AdapterRecording } from './adapter-recording.js';
export { adapterDetectFromSpec, type AdapterDetectSpec } from './detect.js';
export {
  type ClassifiedConsoleRecord,
  type ConsoleAllowlist,
  type ConsoleAllowlistMatch,
  type ConsoleClassifier,
  type ConsoleEventKey,
  type ConsoleRecord,
  createDefaultConsoleClassifier,
  type DiagnosticLevel,
} from './diagnostics.js';
export {
  type ActionCapabilitySource,
  createDefaultRecipeEngine,
  type DefaultRecipeEngineOptions,
  type RecipeCatalog,
  type RecipeEngine,
  type RecipeRunnerOptions,
  type ResolvedActionManifest,
  type TrustedMutationAuthorizeContext,
  type TrustedMutationLoadInput,
} from './engine.js';
export { createMacosAppAdapter, type MacosAppAdapterConfig } from './macos-app.js';
export {
  createRuntimeCapabilityRecordingAdmission,
  type RecordingAdmissionAuthority,
  recordingTargetClaimKey,
} from './recording-admission.js';
export { type AdapterRegistry, createAdapterRegistry, defineAdapter } from './registry.js';
export {
  type ActionCatalog,
  ADAPTER_SDK_VERSION,
  type AdapterBrowser,
  type AdapterCdpTarget,
  type AdapterConsoleFiles,
  type AdapterDependencyBlock,
  type AdapterDetect,
  type AdapterDevice,
  type AdapterDeviceLiveView,
  type AdapterDevices,
  type AdapterDeviceView,
  type AdapterDevServer,
  type AdapterDevServerStop,
  type AdapterDiagnostics,
  type AdapterDoctorCheck,
  type AdapterFailurePatterns,
  type AdapterFlags,
  type AdapterHarness,
  type AdapterHarnessLeaf,
  type AdapterHarnessVerify,
  type AdapterHints,
  type AdapterLaunchContext,
  type AdapterLogFinding,
  type AdapterLogSource,
  type AdapterObservation,
  type AdapterPaint,
  type AdapterPinnedFlags,
  type AdapterPrepare,
  type AdapterReadiness,
  type AdapterRun,
  type AdapterRunPrepareContext,
  type AdapterRuntimeContextSpec,
  type AdapterRuntimeStatus,
  type AdapterSdkVersion,
  type AdapterUiHarness,
  type AdapterUiTransport,
  type CommandEventStream,
  type CommandOptions,
  type HealBoundViolation,
  type HealMutation,
  type HealPolicy,
  type HealState,
  type NativeUiTransport,
  type NativeUiTransportOptions,
  type NetworkCaptureBackend,
  noopStage,
  type ProjectRuntime,
  type RecipeNodeEvent,
  type RecipeRunOptions,
  type RunObserver,
  type StageHandle,
  type StageProgress,
} from './types.js';
export type {
  ActiveVideoRecording,
  RecordingTarget,
  RecordingTargetContext,
  VideoRecorder,
  VideoRecorderStartRequest,
  VideoRecordingResult,
} from '@farmslot/recipe-runner';
export type {
  RecordingAdmission,
  RecordingAdmissionContext,
  RecordingAdmissionLease,
} from '@farmslot/recipe-runner';

/** Node-only retained package reader; portable validation lives at ./evidence. */
export type { SourceFingerprintInputs } from './types.js';
export {
  readRecordedEvidencePackage,
  type RecordedEvidencePackageReadCheck,
  type RecordedEvidencePackageReadIO,
  type RecordedEvidencePackageReadResult,
} from '@farmslot/recipe-runner';
