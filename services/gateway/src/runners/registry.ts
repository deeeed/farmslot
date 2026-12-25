// registry.ts — Runner definitions and helpers (ADR-023 capability model)
// Thin public facade preserving all named exports and types while delegating
// to cohesive, acyclic modules under ./registry/.

export {
  RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS,
  RUNNER_PANE_SAFE_SEND_TIMEOUT_MS,
} from './observability-send-decision.js';
export {
  assertNativeRunner,
  assertRunnerTransport,
  isRunnerPaneRetired,
  resolveSafeSendTimeoutMs,
  retainedReviewerDeliveryPlan,
  reviewerLaunchEnvironmentKeys,
  runnerAppliesOwnSandbox,
  runnerContextResetCommand,
  runnerContinueCommand,
  runnerDefaultModel,
  runnerDefaultSafetyTier,
  runnerFlagsForTier,
  runnerHasNativeTransport,
  runnerIdsMatchingPaneCommand,
  runnerIdsRequiringExplicitTerminationIdentity,
  runnerIdsSafeForUnattributedTermination,
  runnerModelNodeBlocker,
  runnerModelNodePreference,
  runnerNativeResultSchemas,
  runnerNeedsPostLaunchPrompt,
  runnerPersistsSessionFiles,
  runnerProcessPattern,
  runnerProcessPatternSource,
  runnerPromptSubmitKey,
  runnerRequiresAccountResolvedModel,
  runnerRequiresNativeTransport,
  runnerResolvesPreTaskLaunchBlockers,
  runnerRetainedSessionHandoff,
  runnerSessionArchiveKind,
  runnerSessionPortability,
  runnerSessionReloadCapability,
  runnerSupportsEffort,
  runnerSupportsInitialPromptArg,
  runnerSupportsInteractivePrompt,
  runnerSupportsModel,
  runnerSupportsNativeTaskReuse,
  runnerSupportsSessionContinuation,
  runnerSupportsTmuxNudges,
} from './registry/capabilities.js';
export {
  captureRunnerPromptAcceptanceBaseline,
  getRunnerDefinition,
  getRunnerObservability,
  getRunnerSessionUsageProvider,
  isKnownRunner,
  KNOWN_RUNNERS,
  promptAcceptanceBaselineWithoutClock,
  readRunnerTaskProgress,
  readRunnerTurnState,
} from './registry/definitions.js';
export {
  listHarnessProfiles,
  PI_FARMSLOT_EXTENSION_VERSION,
  resolveHarnessProfile,
  resolveRequestedHarnessProfile,
} from './registry/harness-profiles.js';
export {
  assertRunnerPromptSent,
  execRunnerInput,
  execRunnerKeys,
  sendRunnerPrompt,
  submitRunnerPrompt,
  withRunnerPromptMutationBoundary,
} from './registry/input-transport.js';
export {
  detectRunnerLaunchBlocker,
  grokPaneShowsColdStartSession,
  readRunnerLaunchBlocker,
  resolveLaunchBlockerWithFreshEvidence,
  runnerLaunchBlockerAutoActionKey,
  runnerPaneHasDeferredLaunchBlocker,
  runnerPaneShowsWorkspaceTrustPrompt,
} from './registry/launch-blockers.js';
export {
  interruptRunnerTurn,
  prepareRunnerDispatchPrompt,
  resolvePrimaryWorkerTarget,
  runnerLaunchCommandUsesHeadlessPrint,
  runnerSignalShowsCompletion,
  runnerSupportsTmuxNudgesForLaunch,
  runnerTmuxNudgeUnsupportedDescription,
  stripRunnerNoise,
  workerDispatchPrompt,
} from './registry/launch-inspection.js';
export {
  readRunnerActivityFromObservability,
  readRunnerBackgroundWorkState,
  runnerHasDurablePromptHandoff,
} from './registry/observability-probes.js';
export {
  paneShowsBusyComposer,
  runnerLineLooksWaiting,
  runnerPaneComposerDraftState,
  runnerPaneHasBufferedInstruction,
  runnerPaneHasPendingInstruction,
  runnerPaneHasProgressAfterInstruction,
  runnerPaneLooksIdle,
  runnerPaneShouldSubmitExistingInstruction,
  runnerPaneShowsCurrentInteractiveProgress,
  runnerPaneShowsPreSendDuplicateInstruction,
  runnerPaneShowsPromptAccepted,
  runnerPaneShowsSubmittedInstruction,
  runnerPaneShowsTaskAlreadyRunning,
} from './registry/pane-analysis.js';
export { sendRunnerPostLaunchPrompt } from './registry/post-launch-delivery.js';
export {
  sendRunnerInstructionSafely,
  sendRunnerInstructionWithOutcome,
} from './registry/safe-send.js';
export {
  assertSafeRunnerArgumentValue,
  assertSupportedRunnerSpelling,
  type ComposerDraftState,
  DEFAULT_COPILOT_RUNNER,
  type NativeRunnerChoices,
  PromptDeliveryUncertainError,
  type ResolveHarnessProfileOptions,
  type RetainedReviewerDeliveryPlan,
  type RetainedSessionHandoff,
  runnerArgumentValueIsSafe,
  type RunnerDefinition,
  type RunnerFeedbackTiming,
  type RunnerGracefulExitCapability,
  type RunnerInstructionOutcome,
  type RunnerLaunchBlocker,
  type RunnerPromptMutation,
  type RunnerSendRecoveryContext,
  type RunnerSessionContinuation,
  type RunnerSlotRuntimeCleanupOptions,
  type SessionArchiveCapability,
  type SessionPortability,
  type SessionReloadCapability,
  UnsafeRunnerArgumentError,
  WORKER_ENV_PREFIX,
  WORKER_RUN_ENV,
} from './registry/types.js';
export {
  runnerPaneContainsInstruction,
  runnerPaneHasQueuedInstruction,
} from './runner-pane-input.js';
export { DEFAULT_RUNNER, normalizeRunner, RUNNER_ALIASES } from '@farmslot/protocol';
