import type {
  CopilotConfigureParams,
  CopilotFallbackTarget,
  CopilotPresetId,
  CopilotRuntimeSession,
  CopilotUnavailablePolicy,
} from '@farmslot/protocol';

export type CopilotAutostartSafetyTier = 'dangerous' | 'sandboxed';

export const LOCAL_SPARKS_DEEPSEEK_PRESET = {
  id: 'local-sparks-deepseek' as CopilotPresetId,
  label: 'Local Sparks · DeepSeek',
  runner: 'pi',
  model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
  effort: 'medium',
  safetyTier: 'dangerous' as CopilotAutostartSafetyTier,
} as const;

export const DEFAULT_COPILOT_FALLBACK_TARGET: CopilotFallbackTarget = {
  runner: 'codex',
  model: 'gpt-6-astra',
};

export interface CopilotAlwaysOnViewState {
  autostart: boolean;
  safetyTier: CopilotAutostartSafetyTier;
  unavailablePolicy: CopilotUnavailablePolicy;
  fallbackTarget: CopilotFallbackTarget;
  localSparksActive: boolean;
  presetLocked: boolean;
}

type RuntimeConfigSlice = Pick<
  CopilotRuntimeSession,
  | 'status'
  | 'runner'
  | 'model'
  | 'effort'
  | 'autostart'
  | 'autostartSafetyTier'
  | 'unavailablePolicy'
  | 'fallbacks'
>;

export function isCopilotRuntimeActive(
  runtime: Pick<CopilotRuntimeSession, 'status'> | null | undefined,
): boolean {
  return Boolean(
    runtime && ['starting', 'running', 'reconnecting', 'stopping'].includes(runtime.status),
  );
}

export function isLocalSparksPresetActive(
  runtime: Pick<CopilotRuntimeSession, 'runner' | 'model' | 'effort'> | null | undefined,
): boolean {
  if (!runtime) return false;
  return (
    runtime.runner === LOCAL_SPARKS_DEEPSEEK_PRESET.runner &&
    runtime.model === LOCAL_SPARKS_DEEPSEEK_PRESET.model &&
    (runtime.effort ?? null) === LOCAL_SPARKS_DEEPSEEK_PRESET.effort
  );
}

export function copilotAlwaysOnState(
  runtime: RuntimeConfigSlice | null | undefined,
): CopilotAlwaysOnViewState {
  const localSparksActive = isLocalSparksPresetActive(runtime);
  const safetyTier: CopilotAutostartSafetyTier =
    runtime?.autostartSafetyTier === 'sandboxed' ? 'sandboxed' : 'dangerous';
  return {
    autostart: Boolean(runtime?.autostart),
    safetyTier,
    unavailablePolicy: runtime?.unavailablePolicy === 'fallback' ? 'fallback' : 'skip',
    fallbackTarget: runtime?.fallbacks?.[0] ?? DEFAULT_COPILOT_FALLBACK_TARGET,
    localSparksActive,
    presetLocked: isCopilotRuntimeActive(runtime) && !localSparksActive,
  };
}

export function buildToggleAutostartParams(
  runtime: Pick<CopilotRuntimeSession, 'autostart' | 'autostartSafetyTier'> | null | undefined,
  enabled: boolean,
): CopilotConfigureParams {
  if (!enabled) return { autostart: false };
  const tier: CopilotAutostartSafetyTier =
    runtime?.autostartSafetyTier === 'sandboxed' || runtime?.autostartSafetyTier === 'dangerous'
      ? runtime.autostartSafetyTier
      : 'dangerous';
  return {
    autostart: true,
    safetyTier: tier,
  };
}

export function buildLocalSparksPresetParams(): CopilotConfigureParams {
  return {
    preset: LOCAL_SPARKS_DEEPSEEK_PRESET.id,
    autostart: true,
    safetyTier: LOCAL_SPARKS_DEEPSEEK_PRESET.safetyTier,
  };
}

export function buildSafetyTierParams(tier: CopilotAutostartSafetyTier): CopilotConfigureParams {
  return { safetyTier: tier };
}

export function buildUnavailablePolicyParams(
  runtime: Pick<CopilotRuntimeSession, 'fallbacks'> | null | undefined,
  policy: CopilotUnavailablePolicy,
): CopilotConfigureParams {
  if (policy === 'fallback') {
    // Omit fallbacks when the gateway already has an ordered fallback chain so its effort and
    // secondary entries stay intact.
    if (runtime?.fallbacks?.length) {
      return { unavailablePolicy: 'fallback' };
    }
    return {
      unavailablePolicy: 'fallback',
      fallbacks: [DEFAULT_COPILOT_FALLBACK_TARGET],
    };
  }
  return { unavailablePolicy: 'skip' };
}

export function buildUpdatedPrimaryFallbackParams(
  runtime: Pick<CopilotRuntimeSession, 'fallbacks'> | null | undefined,
  runner: string,
  model: string,
): CopilotConfigureParams {
  const nextRunner = runner.trim();
  const nextModel = model.trim();
  const existing = runtime?.fallbacks ?? [];
  const first = existing[0];
  if (first && first.runner === nextRunner && first.model === nextModel) {
    return { unavailablePolicy: 'fallback' };
  }
  const updatedFirst: CopilotFallbackTarget = {
    runner: nextRunner || DEFAULT_COPILOT_FALLBACK_TARGET.runner,
    model: nextModel || DEFAULT_COPILOT_FALLBACK_TARGET.model,
    ...(first && first.runner === nextRunner && first.effort !== undefined
      ? { effort: first.effort }
      : {}),
  };
  return {
    unavailablePolicy: 'fallback',
    fallbacks: [updatedFirst, ...existing.slice(1)],
  };
}
