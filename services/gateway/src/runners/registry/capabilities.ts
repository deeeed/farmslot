import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import {
  type NativeResultSchema,
  normalizeRunner,
  type SafetyTier,
  type ScriptedRunnerConfig,
} from '@farmslot/protocol';

import { nodeModelCatalogs } from '../model-catalog.js';
import {
  RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS,
  RUNNER_PANE_SAFE_SEND_TIMEOUT_MS,
} from '../observability-send-decision.js';

import {
  getRunnerDefinition,
  getRunnerObservability,
  isKnownRunner,
  KNOWN_RUNNERS,
} from './definitions.js';
import {
  type RetainedReviewerDeliveryPlan,
  type RetainedSessionHandoff,
  runnerArgumentValueIsSafe,
  type SessionArchiveCapability,
  type SessionPortability,
  type SessionReloadCapability,
  UNSAFE_BROAD_PROCESS_MATCHERS,
} from './types.js';

/**
 * ADR-032 Phase 3: is the pane retired for this runner's send/idle/pending decisions?
 *
 * Hook-only send decisions require an intrinsic capability profile: the runner must be
 * `event-driven` with a hook observability provider AND not require the busy-composer pane poll.
 */
export function isRunnerPaneRetired(runnerId?: string | null): boolean {
  if (!runnerId) return false;
  const def = getRunnerDefinition(runnerId);
  if (def.observabilityScope !== 'event-driven' || !getRunnerObservability(runnerId)) return false;
  return def.requiresBusyComposerPoll !== true;
}

export function runnerSupportsInitialPromptArg(runnerId: string): boolean {
  return isKnownRunner(runnerId) && getRunnerDefinition(runnerId).supportsInitialPromptArg === true;
}

export function resolveSafeSendTimeoutMs(runnerId: string): number {
  const def = getRunnerDefinition(runnerId);
  if (def.observabilityScope === 'event-driven' && getRunnerObservability(runnerId)) {
    return RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS;
  }
  return RUNNER_PANE_SAFE_SEND_TIMEOUT_MS;
}

/**
 * Runner's fallback safety tier (ADR-023). Consulted only when neither the
 * Run nor the project config specified one. Unknown runners default to sandboxed.
 */
export function runnerDefaultSafetyTier(runnerId?: string | null): SafetyTier {
  if (!isKnownRunner(runnerId)) return 'sandboxed';
  return getRunnerDefinition(runnerId).defaultSafetyTier;
}

export function runnerDefaultModel(runnerId?: string | null): string | null {
  if (!isKnownRunner(runnerId)) return null;
  return getRunnerDefinition(runnerId).defaultModel;
}

/**
 * Runners with a strict per-account catalog and no static default model (such as Antigravity)
 * must resolve a concrete model for the selected account rather than falling back to another runner's default.
 */
export function runnerRequiresAccountResolvedModel(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  const def = getRunnerDefinition(runnerId);
  return (
    def.defaultModel === null &&
    Boolean(
      def.modelCatalog &&
      'nodeCommand' in def.modelCatalog &&
      def.modelCatalog.strictAccountCatalog,
    )
  );
}

export function runnerAppliesOwnSandbox(runnerId: string, tier?: SafetyTier): boolean {
  if (!isKnownRunner(runnerId)) return false;
  const def = getRunnerDefinition(runnerId);
  return def.ownSandboxTiers?.includes(tier ?? def.defaultSafetyTier) ?? false;
}

/**
 * Resolve the CLI flags a runner should launch with for a given tier. Falls
 * back to the runner's default tier when `tier` is omitted.
 */
export function runnerFlagsForTier(runnerId: string, tier?: SafetyTier): string[] {
  if (!isKnownRunner(runnerId)) return [];
  const def = getRunnerDefinition(runnerId);
  const effective = tier ?? runnerDefaultSafetyTier(runnerId);
  return def.flagsByTier[effective] ?? [];
}

/**
 * Cross-runner compat check. Fails fast on obvious runner/model mismatches before slot allocation.
 * `'unknown'` passes through — it's a placeholder, not a real model name.
 */
export function runnerSupportsModel(
  runnerId: string | null | undefined,
  model: string | null | undefined,
): boolean {
  if (!model) return true;
  if (!runnerArgumentValueIsSafe(model)) return false;
  return getRunnerDefinition(runnerId).acceptsModel(model);
}

/**
 * Why a slot on `machine` cannot run `model`: a per-node catalog lists the model
 * on other nodes but a fresh listing excludes it here. Stale or missing listings
 * cannot refuse execution.
 */
export function runnerModelNodeBlocker(
  runnerId: string,
  model: string,
  machine: string,
  transport: 'tmux' | 'native' = 'tmux',
): string | null {
  const definition = getRunnerDefinition(runnerId);
  const source = definition.modelCatalog;
  if (!source || !('nodeCommand' in source) || !model.trim() || model === 'unknown') return null;
  return nodeModelCatalogs.blocker(
    definition.id,
    source.resolveModel?.(model) ?? model,
    machine,
    transport,
  );
}

/** Placement hint from the last successful listing, including stale listings. */
export function runnerModelNodePreference(
  runnerId: string,
  model: string,
  machine: string,
): boolean {
  const definition = getRunnerDefinition(runnerId);
  const source = definition.modelCatalog;
  if (!source || !('nodeCommand' in source) || !model.trim() || model === 'unknown') return false;
  return (
    nodeModelCatalogs
      .listing(definition.id, machine)
      ?.includes(source.resolveModel?.(model) ?? model) ?? false
  );
}

export function runnerSupportsEffort(runnerId: string, model: string, effort?: string): boolean {
  if (effort === undefined || effort === 'auto') return true;
  return (
    runnerArgumentValueIsSafe(effort) &&
    (getRunnerDefinition(runnerId).acceptsEffort?.(model, effort) ?? false)
  );
}

export function runnerSupportsInteractivePrompt(
  runnerId?: string | null,
  scripted?: ScriptedRunnerConfig,
): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId, scripted).supportsInteractivePrompt;
}

export function runnerSupportsTmuxNudges(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).supportsTmuxNudges;
}

/** True when this runner declares native-only execution and cannot launch in tmux. */
export function runnerRequiresNativeTransport(runnerId?: string | null): boolean {
  if (!runnerId) return false;
  const normalized = normalizeRunner(runnerId);
  return isKnownRunner(normalized) && getRunnerDefinition(normalized).nativeOnly === true;
}

/** Native chat and farm workers launch through the runner's native adapter. */
export function assertRunnerTransport(runner: string, transport: 'tmux' | 'native'): void {
  if (transport === 'native') assertNativeRunner(runner);
  else if (getRunnerDefinition(runner).nativeOnly)
    throw new Error('This agent requires native transport');
}

export function runnerHasNativeTransport(runner: string): boolean {
  return Boolean(KNOWN_RUNNERS[runner]?.nativeTransport);
}

export function assertNativeRunner(runner: string): void {
  if (!runnerHasNativeTransport(runner))
    throw new Error(`Runner has no native transport: ${runner}`);
}

export function runnerSupportsNativeTaskReuse(runnerId?: string | null): boolean {
  return (
    isKnownRunner(runnerId) &&
    Boolean(getRunnerDefinition(runnerId).nativeTransport) &&
    getRunnerDefinition(runnerId).sessionContinuation.native
  );
}

/** Support is declared once; runtime ownership and exact session checks still apply. */
export function runnerSupportsSessionContinuation(
  runnerId: string | null | undefined,
  transport: 'tmux' | 'native',
): boolean {
  if (!isKnownRunner(runnerId)) return false;
  const capability = getRunnerDefinition(runnerId).sessionContinuation;
  return transport === 'native' ? capability.native : capability.terminal !== null;
}

export function runnerNeedsPostLaunchPrompt(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).needsPostLaunchPrompt;
}

export function runnerResolvesPreTaskLaunchBlockers(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).resolvesPreTaskLaunchBlockers;
}

export function runnerContinueCommand(runnerId?: string | null): string | null {
  if (!isKnownRunner(runnerId)) return null;
  return getRunnerDefinition(runnerId).continueCommand;
}

export function runnerContextResetCommand(runnerId?: string | null): string | null {
  if (!isKnownRunner(runnerId)) return null;
  return getRunnerDefinition(runnerId).contextResetCommand;
}

/** COLD always replaces the process with a fresh session. WARM cannot reset or relaunch cold. */
export function retainedReviewerDeliveryPlan(
  runnerId: string,
  mode: 'warm' | 'cold',
  _loopNumber: number,
): RetainedReviewerDeliveryPlan {
  if (mode === 'cold') return { kind: 'cold-relaunch', resetContext: false };
  if (!runnerSupportsSessionContinuation(runnerId, 'tmux'))
    return { kind: 'cold-relaunch', resetContext: false };
  return { kind: 'in-place', resetContext: false };
}

export function runnerPersistsSessionFiles(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).persistsSessionFiles;
}

export function runnerSessionArchiveKind(runnerId?: string | null): SessionArchiveCapability {
  if (!isKnownRunner(runnerId)) return 'none';
  return getRunnerDefinition(runnerId).sessionArchive;
}

export function runnerRetainedSessionHandoff(runnerId?: string | null): RetainedSessionHandoff {
  if (!isKnownRunner(runnerId)) return 'unsupported';
  return getRunnerDefinition(runnerId).retainedSessionHandoff;
}

export function runnerSessionReloadCapability(runnerId?: string | null): SessionReloadCapability {
  return runnerSupportsSessionContinuation(runnerId, 'tmux') ? 'with-prompt' : 'none';
}

/**
 * Whether this runner's persisted session resolves outside the working
 * directory it was recorded in. Fails closed to `workspace` for unregistered runners.
 */
export function runnerSessionPortability(runnerId?: string | null): SessionPortability {
  if (!isKnownRunner(runnerId)) return 'workspace';
  return getRunnerDefinition(runnerId).sessionPortability;
}

export function runnerProcessPattern(runnerId?: string | null): RegExp {
  if (!isKnownRunner(runnerId)) {
    const normalized = normalizeRunner(runnerId);
    return normalized ? new RegExp(normalized) : /^$/;
  }
  const matchers = getRunnerDefinition(runnerId).processMatchers;
  if (matchers.length === 0) return /^$/;
  return new RegExp(matchers.join('|'));
}

export function runnerProcessPatternSource(runnerId?: string | null): string {
  const normalized = normalizeRunner(runnerId);
  if (runnerId == null || runnerId === '') {
    return [
      ...new Set(
        Object.values(KNOWN_RUNNERS)
          .flatMap((definition) => definition.processMatchers)
          .filter((matcher) => !UNSAFE_BROAD_PROCESS_MATCHERS.has(matcher.trim())),
      ),
    ].join('|');
  }
  if (!isKnownRunner(runnerId)) return normalized;
  const matchers = getRunnerDefinition(runnerId).processMatchers;
  return matchers.length > 0 ? matchers.join('|') : normalized;
}

export function runnerIdsSafeForUnattributedTermination(): string[] {
  return Object.values(KNOWN_RUNNERS)
    .filter(
      (definition) =>
        !definition.requiresExplicitTerminationIdentity && definition.processMatchers.length > 0,
    )
    .map((definition) => definition.id);
}

export function runnerIdsRequiringExplicitTerminationIdentity(): string[] {
  return Object.values(KNOWN_RUNNERS)
    .filter((definition) => definition.requiresExplicitTerminationIdentity)
    .map((definition) => definition.id);
}

/**
 * Runners whose process matchers hit a pane's foreground command. Only runners
 * that can be attributed without a recorded identity qualify.
 */
export function runnerIdsMatchingPaneCommand(command?: string | null): string[] {
  const value = command?.trim();
  if (!value) return [];
  return runnerIdsSafeForUnattributedTermination().filter((runnerId) =>
    runnerProcessPattern(runnerId).test(value),
  );
}

export function runnerPromptSubmitKey(runnerId?: string | null): 'Enter' | 'C-m' {
  return getRunnerDefinition(runnerId).promptSubmitKey;
}

/** Workflow policy consumes adapter capability, independently of the producing worker transport. */
export function runnerNativeResultSchemas(runner: string): readonly NativeResultSchema[] {
  return nativeRunnerDefinitions[runner]?.adapter.capabilities.structuredResultSchemas ?? [];
}

/** The same runner capability selects credentials at launch and binds reviewer reuse. */
export function reviewerLaunchEnvironmentKeys(
  runner: string,
  model: string,
  environment: NodeJS.ProcessEnv,
): string[] {
  const definition = getRunnerDefinition(runner);
  return [
    ...new Set([
      'HOME',
      ...(definition.reviewResumeEnvironment?.(environment) ?? []),
      ...(definition.blindModelEnvironment?.(model, environment) ?? []),
    ]),
  ].sort();
}
