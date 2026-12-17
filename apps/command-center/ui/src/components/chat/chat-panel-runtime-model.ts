import {
  type CopilotConfigureParams,
  type CopilotDangerousLaunchBinding,
  type CopilotFallbackTarget,
  type CopilotMemoryGetResult,
  type CopilotPresetId,
  type CopilotRuntimeSession,
  type CopilotSoulGetResult,
  type CopilotStartParams,
  type CopilotStatusResult,
  type CopilotUnavailablePolicy,
  MAX_COPILOT_MEMORY_BYTES,
  MAX_COPILOT_SOUL_BYTES,
  Methods,
} from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';
import {
  DEFAULT_REVIEW_DISPATCH_CATALOG,
  type ReviewDispatchCatalog,
  runnerOption,
} from '@farmslot/review-dispatch';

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

export interface CopilotRuntimeBadge {
  kind: 'fallback' | 'skipped';
  text: string;
}

export interface CopilotFallbackDraft {
  runner: string;
  model: string | null;
  effort: string | null;
}

export interface CopilotAlwaysOnDraft {
  autostart: boolean;
  safetyTier: CopilotAutostartSafetyTier;
  savedSafetyTier?: CopilotAutostartSafetyTier;
  unavailablePolicy: CopilotUnavailablePolicy;
  fallback: CopilotFallbackDraft;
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
  fallback?: {
    runner: string;
    model?: string | null;
    effort?: string | null;
  };
  catalog?: ReviewDispatchCatalog;
  existingFallbacks?: readonly CopilotFallbackTarget[];
}

/**
 * Only an open panel shows the runtime. Its status depends on every run, slot and worker
 * change, so a closed panel holding it would reread it all the time on a busy farm.
 */
export function copilotStatusQuery(open: boolean): ResourceQuery<CopilotStatusResult> | undefined {
  return open ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}) : undefined;
}

export function copilotSoulQuery(open: boolean): ResourceQuery<CopilotSoulGetResult> | undefined {
  return open ? resourceQuery<CopilotSoulGetResult>(Methods.COPILOT_SOUL_GET, {}) : undefined;
}

export function copilotMemoryQuery(
  open: boolean,
): ResourceQuery<CopilotMemoryGetResult> | undefined {
  return open ? resourceQuery<CopilotMemoryGetResult>(Methods.COPILOT_MEMORY_GET, {}) : undefined;
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function validateCopilotSoulDraft(draft: string): string | null {
  if (!draft.trim())
    return 'SOUL.md cannot be empty. Use Clear Custom Layer to keep only the bundled playbook.';
  const bytes = utf8ByteLength(draft);
  if (bytes > MAX_COPILOT_SOUL_BYTES) {
    return `SOUL.md exceeds the ${Math.round(MAX_COPILOT_SOUL_BYTES / 1024)} KB limit (${bytes.toLocaleString()} / ${MAX_COPILOT_SOUL_BYTES.toLocaleString()} bytes).`;
  }
  return null;
}

export function validateCopilotMemoryDraft(draft: string): string | null {
  const bytes = utf8ByteLength(draft);
  if (bytes > MAX_COPILOT_MEMORY_BYTES) {
    return `MEMORY.md exceeds the ${Math.round(MAX_COPILOT_MEMORY_BYTES / 1024)} KB limit (${bytes.toLocaleString()} / ${MAX_COPILOT_MEMORY_BYTES.toLocaleString()} bytes). Prune stale entries and save again.`;
  }
  return null;
}

export function copilotMemoryBudgetPercent(bytes: number): number {
  if (bytes <= 0) return 0;
  return Math.min(100, Math.round((bytes / MAX_COPILOT_MEMORY_BYTES) * 100));
}

export function copilotMemoryBudgetTone(bytes: number): 'normal' | 'warning' | 'over' {
  if (bytes > MAX_COPILOT_MEMORY_BYTES) return 'over';
  if (bytes >= Math.floor(MAX_COPILOT_MEMORY_BYTES * 0.85)) return 'warning';
  return 'normal';
}

export function copilotRuntimeStatusLabel(status: string): string {
  return `${status.slice(0, 1).toUpperCase()}${status.slice(1)}`;
}

export function copilotRuntimeStatusBadge(
  session:
    | Pick<
        CopilotRuntimeSession,
        | 'status'
        | 'autostart'
        | 'unavailablePolicy'
        | 'terminalReason'
        | 'activeFallback'
        | 'providerStatus'
      >
    | undefined,
): CopilotRuntimeBadge | null {
  if (!session) return null;
  if ((session.status === 'running' || session.status === 'starting') && session.activeFallback) {
    return {
      kind: 'fallback',
      text: `Fallback: ${session.activeFallback.runner}/${session.activeFallback.model}`,
    };
  }
  const skippedByAutostart =
    session.status === 'stopped' &&
    session.autostart === true &&
    session.providerStatus?.reachable === false &&
    (session.terminalReason?.startsWith('provider-unavailable:') ||
      (session.unavailablePolicy === 'skip' && !session.terminalReason));
  if (skippedByAutostart) {
    const reason = session.providerStatus?.reason?.trim() || 'provider offline';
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
  const savedSafetyTier: CopilotAutostartSafetyTier | undefined =
    session.autostartSafetyTier === 'dangerous' || session.autostartSafetyTier === 'sandboxed'
      ? session.autostartSafetyTier
      : undefined;
  return {
    autostart: Boolean(session.autostart),
    safetyTier: savedSafetyTier ?? 'dangerous',
    savedSafetyTier,
    unavailablePolicy: session.unavailablePolicy === 'fallback' ? 'fallback' : 'skip',
    fallback: {
      runner: firstFallback?.runner ?? DEFAULT_COPILOT_FALLBACK_TARGET.runner,
      model: firstFallback?.model ?? DEFAULT_COPILOT_FALLBACK_TARGET.model,
      effort: firstFallback?.effort === 'auto' ? null : (firstFallback?.effort ?? null),
    },
    preset: matchesLocalSparksPreset(session) ? LOCAL_SPARKS_DEEPSEEK_PRESET.id : undefined,
  };
}

export function nextSafetyTierOnAutostartToggle(
  previousAutostart: boolean,
  nextAutostart: boolean,
  currentTier: CopilotAutostartSafetyTier,
  savedTier: CopilotAutostartSafetyTier | undefined,
  tierTouched: boolean,
): CopilotAutostartSafetyTier {
  if (!previousAutostart && nextAutostart && !tierTouched && savedTier === undefined) {
    return 'dangerous';
  }
  return currentTier;
}

function normalizeOptionalEffort(effort: string | null | undefined): string | null {
  if (!effort || effort === 'auto') return null;
  return effort;
}

function resolveNextFallbacks(
  unavailablePolicy: CopilotUnavailablePolicy,
  fallback: CopilotConfigureDraftInput['fallback'],
  catalog: ReviewDispatchCatalog = DEFAULT_REVIEW_DISPATCH_CATALOG,
  existingFallbacks?: readonly CopilotFallbackTarget[],
): CopilotFallbackTarget[] | undefined {
  if (unavailablePolicy !== 'fallback') return undefined;
  const runner = fallback?.runner.trim() || DEFAULT_COPILOT_FALLBACK_TARGET.runner;
  const fallbackDefaultModel = runnerOption(runner, catalog).defaultModel ?? '';
  const model =
    fallback?.model?.trim() || fallbackDefaultModel || DEFAULT_COPILOT_FALLBACK_TARGET.model;
  const effort = normalizeOptionalEffort(fallback?.effort);
  const existingFirst = existingFallbacks?.[0];
  // Omit fallbacks when the primary fallback selection is unchanged so the gateway preserves
  // its saved effort and any secondary fallback targets verbatim.
  if (
    existingFirst &&
    existingFirst.runner === runner &&
    existingFirst.model === model &&
    normalizeOptionalEffort(existingFirst.effort) === effort
  ) {
    return undefined;
  }
  const nextFirst: CopilotFallbackTarget = {
    runner,
    model,
    ...(effort ? { effort } : {}),
  };
  const rest = existingFallbacks ? existingFallbacks.slice(1) : [];
  return [nextFirst, ...rest];
}

export function buildCopilotConfigureParams(
  input: CopilotConfigureDraftInput,
): CopilotConfigureParams {
  const usePreset =
    input.preset === LOCAL_SPARKS_DEEPSEEK_PRESET.id && matchesLocalSparksPreset(input);
  const fallbacks = resolveNextFallbacks(
    input.unavailablePolicy,
    input.fallback,
    input.catalog,
    input.existingFallbacks,
  );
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
