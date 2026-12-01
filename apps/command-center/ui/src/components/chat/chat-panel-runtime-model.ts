import {
  type CopilotConfigureParams,
  type CopilotDangerousLaunchBinding,
  type CopilotFallbackTarget,
  type CopilotPresetId,
  type CopilotRuntimeSession,
  type CopilotStartParams,
  type CopilotStatusResult,
  type CopilotUnavailablePolicy,
  Methods,
} from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

export type CopilotAutostartSafetyTier = 'dangerous' | 'sandboxed';

export const LOCAL_SPARKS_DEEPSEEK_PRESET = {
  id: 'local-sparks-deepseek' as CopilotPresetId,
  label: 'Local Sparks · DeepSeek V4.1 Flash',
  runner: 'pi',
  model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
  effort: 'medium',
  safetyTier: 'dangerous' as CopilotAutostartSafetyTier,
} as const;

export const DEFAULT_COPILOT_FALLBACK_TARGET: CopilotFallbackTarget = {
  runner: 'codex',
  model: 'gpt-6-astra',
};

export const COPILOT_FALLBACK_RUNNERS = ['codex', 'claude', 'cursor', 'pi'] as const;

export interface CopilotRuntimeBadge {
  kind: 'fallback' | 'skipped';
  text: string;
}

export interface CopilotAlwaysOnDraft {
  autostart: boolean;
  safetyTier: CopilotAutostartSafetyTier;
  unavailablePolicy: CopilotUnavailablePolicy;
  fallbackRunner: string;
  fallbackModel: string;
  preset?: CopilotPresetId;
}

export interface CopilotConfigureDraftInput {
  preset?: CopilotPresetId;
  runner: string;
  model?: string | null;
  effort?: string | null;
  autostart: boolean;
  safetyTier: CopilotAutostartSafetyTier;
  unavailablePolicy: CopilotUnavailablePolicy;
  fallbackRunner: string;
  fallbackModel: string;
}

/**
 * Only an open panel shows the runtime. Its status depends on every run, slot and worker
 * change, so a closed panel holding it would reread it all the time on a busy farm.
 */
export function copilotStatusQuery(open: boolean): ResourceQuery<CopilotStatusResult> | undefined {
  return open ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}) : undefined;
}

export function copilotRuntimeStatusLabel(status: string): string {
  return `${status.slice(0, 1).toUpperCase()}${status.slice(1)}`;
}

export function copilotRuntimeStatusBadge(
  session: Pick<CopilotRuntimeSession, 'status' | 'activeFallback' | 'providerStatus'> | undefined,
): CopilotRuntimeBadge | null {
  if (!session) return null;
  if (session.activeFallback) {
    return {
      kind: 'fallback',
      text: `Fallback: ${session.activeFallback.runner}/${session.activeFallback.model}`,
    };
  }
  if (session.providerStatus?.reachable === false && session.status === 'stopped') {
    const reason = session.providerStatus.reason?.trim() || 'provider offline';
    return {
      kind: 'skipped',
      text: `Skipped · ${reason}`,
    };
  }
  return null;
}

export function matchesLocalSparksPreset(input: {
  runner?: string;
  model?: string | null;
  effort?: string | null;
}): boolean {
  return (
    input.runner === LOCAL_SPARKS_DEEPSEEK_PRESET.runner &&
    input.model === LOCAL_SPARKS_DEEPSEEK_PRESET.model &&
    (input.effort ?? null) === LOCAL_SPARKS_DEEPSEEK_PRESET.effort
  );
}

export function copilotAlwaysOnDraftFromSession(
  session: Pick<
    CopilotRuntimeSession,
    | 'runner'
    | 'model'
    | 'effort'
    | 'autostart'
    | 'autostartSafetyTier'
    | 'unavailablePolicy'
    | 'fallbacks'
  >,
): CopilotAlwaysOnDraft {
  const firstFallback = session.fallbacks?.[0];
  const safetyTier: CopilotAutostartSafetyTier =
    session.autostartSafetyTier === 'dangerous' || session.autostartSafetyTier === 'sandboxed'
      ? session.autostartSafetyTier
      : 'dangerous';
  return {
    autostart: Boolean(session.autostart),
    safetyTier,
    unavailablePolicy: session.unavailablePolicy === 'fallback' ? 'fallback' : 'skip',
    fallbackRunner: firstFallback?.runner ?? DEFAULT_COPILOT_FALLBACK_TARGET.runner,
    fallbackModel: firstFallback?.model ?? DEFAULT_COPILOT_FALLBACK_TARGET.model,
    preset: matchesLocalSparksPreset(session) ? LOCAL_SPARKS_DEEPSEEK_PRESET.id : undefined,
  };
}

export function nextSafetyTierOnAutostartToggle(
  previousAutostart: boolean,
  nextAutostart: boolean,
  currentTier: CopilotAutostartSafetyTier,
  tierTouched: boolean,
): CopilotAutostartSafetyTier {
  if (!previousAutostart && nextAutostart && !tierTouched) return 'dangerous';
  return currentTier;
}

export function buildCopilotConfigureParams(
  input: CopilotConfigureDraftInput,
): CopilotConfigureParams {
  const usePreset =
    input.preset === LOCAL_SPARKS_DEEPSEEK_PRESET.id && matchesLocalSparksPreset(input);
  const fallbackRunner = input.fallbackRunner.trim();
  const fallbackModel = input.fallbackModel.trim();
  const fallbacks: CopilotFallbackTarget[] | undefined =
    input.unavailablePolicy === 'fallback'
      ? fallbackRunner && fallbackModel
        ? [{ runner: fallbackRunner, model: fallbackModel }]
        : [DEFAULT_COPILOT_FALLBACK_TARGET]
      : undefined;
  return {
    ...(usePreset ? { preset: LOCAL_SPARKS_DEEPSEEK_PRESET.id } : {}),
    runner: input.runner,
    model: input.model ?? undefined,
    effort: input.effort ?? 'auto',
    autostart: input.autostart,
    safetyTier: input.safetyTier,
    unavailablePolicy: input.unavailablePolicy,
    ...(fallbacks ? { fallbacks } : {}),
  };
}

export function dangerousLaunchSummary(binding: CopilotDangerousLaunchBinding): string {
  return `${binding.checkout} · ${binding.branch} · ${binding.dirtyFileCount} dirty · ${binding.runner}/${binding.model}${binding.effort ? ` · ${binding.effort} effort` : ''}`;
}

export function dangerousStartParams(
  binding: CopilotDangerousLaunchBinding,
  typedPhrase: string,
): CopilotStartParams | null {
  if (typedPhrase !== binding.typedPhrase) return null;
  return {
    safetyTier: 'dangerous',
    runner: binding.runner,
    model: binding.model,
    ...(binding.effort !== undefined ? { effort: binding.effort } : {}),
    confirmation: {
      fingerprint: binding.fingerprint,
      typedPhrase,
      warningAcknowledged: true,
    },
  };
}
