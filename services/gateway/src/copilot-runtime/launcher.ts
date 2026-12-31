import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  COPILOT_TMUX_SESSION,
  type CopilotConfigureParams,
  type CopilotFallbackTarget,
  type CopilotPresetId,
  type CopilotSessionHygienePolicy,
  type CopilotUnavailablePolicy,
  DEFAULT_COPILOT_HYGIENE_POLICY,
  parseCopilotPersonaUpdate,
  type SafetyTier,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { getGatewayListenSnapshot } from '../core/listen-address.js';
import { farmslotRoot } from '../projects/repo-root.js';
import {
  DEFAULT_COPILOT_RUNNER,
  getRunnerDefinition,
  isKnownRunner,
  normalizeRunner,
  runnerDefaultModel,
  runnerSupportsEffort,
} from '../runners/registry.js';

const execFileAsync = promisify(execFile);
export { COPILOT_TMUX_SESSION };

/** First-class Co-Pilot presets operators can select in UI or onboarding. */
export const COPILOT_PRESETS: Record<
  CopilotPresetId,
  { runner: string; model: string; effort: string }
> = {
  'local-sparks-deepseek': {
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    effort: 'medium',
  },
};

export function resolveCopilotPreset(preset: CopilotPresetId): {
  runner: string;
  model: string;
  effort: string;
} {
  if (!Object.hasOwn(COPILOT_PRESETS, preset)) {
    throw new Error(`Unsupported Co-Pilot preset '${String(preset)}'`);
  }
  return resolveCopilotRunner(COPILOT_PRESETS[preset]);
}

export interface CopilotProviderProbeResult {
  reachable: boolean;
  reason?: string;
}

export type CopilotProviderProbe = (target: {
  runner: string;
  model: string;
}) => Promise<CopilotProviderProbeResult>;

export function envCopilotAutostartEnabled(): boolean {
  const raw = process.env.FARMSLOT_COPILOT_AUTOSTART?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function envCopilotSafetyTier(): 'dangerous' | 'sandboxed' | undefined {
  const raw = process.env.FARMSLOT_COPILOT_SAFETY_TIER?.trim().toLowerCase();
  if (raw === 'dangerous' || raw === 'sandboxed') return raw;
  return undefined;
}

export function envCopilotUnavailablePolicy(): CopilotUnavailablePolicy {
  const raw = process.env.FARMSLOT_COPILOT_UNAVAILABLE_POLICY?.trim().toLowerCase();
  return raw === 'fallback' ? 'fallback' : 'skip';
}

export function validateCopilotSafetyTier(tier: SafetyTier): SafetyTier {
  if (tier !== 'dangerous' && tier !== 'sandboxed') {
    throw new Error('Co-Pilot supports sandboxed or dangerous safety tiers only');
  }
  return tier;
}

export function validateCopilotUnavailablePolicy(
  policy: CopilotUnavailablePolicy,
): CopilotUnavailablePolicy {
  if (policy !== 'skip' && policy !== 'fallback') {
    throw new Error(`Unsupported Co-Pilot unavailablePolicy '${String(policy)}'`);
  }
  return policy;
}

export function resolveCopilotFallbacks(
  fallbacks: readonly CopilotFallbackTarget[],
): CopilotFallbackTarget[] {
  return fallbacks.map((candidate) => resolveCopilotRunner(candidate));
}

export function resolveCopilotHygienePolicy(
  input?: Partial<CopilotSessionHygienePolicy>,
): CopilotSessionHygienePolicy {
  return {
    autoRollover: input?.autoRollover ?? DEFAULT_COPILOT_HYGIENE_POLICY.autoRollover,
    rolloverContextPercent:
      input?.rolloverContextPercent ?? DEFAULT_COPILOT_HYGIENE_POLICY.rolloverContextPercent,
    hardContextPercent:
      input?.hardContextPercent ?? DEFAULT_COPILOT_HYGIENE_POLICY.hardContextPercent,
    maxSessionAgeHours:
      input?.maxSessionAgeHours ?? DEFAULT_COPILOT_HYGIENE_POLICY.maxSessionAgeHours,
    idleMinutesBeforeRollover:
      input?.idleMinutesBeforeRollover ?? DEFAULT_COPILOT_HYGIENE_POLICY.idleMinutesBeforeRollover,
  };
}

function assertBoundedNumber(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Co-Pilot ${name} must be a finite number between ${min} and ${max}`);
  }
  return value;
}

/** Persona fields for `copilot.configure`; a cleared field is removed rather than stored. */
export function copilotPersonaPatch(
  params: Pick<CopilotConfigureParams, 'displayName' | 'pinnedSkills'>,
): { displayName?: string; pinnedSkills?: string[] } {
  const update = parseCopilotPersonaUpdate(params);
  return {
    ...('displayName' in update ? { displayName: update.displayName ?? undefined } : {}),
    ...('pinnedSkills' in update ? { pinnedSkills: update.pinnedSkills ?? undefined } : {}),
  };
}

export function validateCopilotHygienePolicyUpdate(
  current: CopilotSessionHygienePolicy,
  update: Partial<CopilotSessionHygienePolicy>,
): CopilotSessionHygienePolicy {
  if (update.autoRollover !== undefined && typeof update.autoRollover !== 'boolean') {
    throw new Error('Co-Pilot autoRollover must be a boolean');
  }
  const rolloverContextPercent =
    update.rolloverContextPercent !== undefined
      ? assertBoundedNumber('rolloverContextPercent', update.rolloverContextPercent, 10, 95)
      : current.rolloverContextPercent;
  const hardContextPercent =
    update.hardContextPercent !== undefined
      ? assertBoundedNumber('hardContextPercent', update.hardContextPercent, 15, 99)
      : current.hardContextPercent;
  if (rolloverContextPercent >= hardContextPercent) {
    throw new Error(
      `Co-Pilot rolloverContextPercent (${rolloverContextPercent}) must be less than hardContextPercent (${hardContextPercent})`,
    );
  }
  const maxSessionAgeHours =
    update.maxSessionAgeHours !== undefined
      ? assertBoundedNumber('maxSessionAgeHours', update.maxSessionAgeHours, 1, 720)
      : current.maxSessionAgeHours;
  const idleMinutesBeforeRollover =
    update.idleMinutesBeforeRollover !== undefined
      ? assertBoundedNumber('idleMinutesBeforeRollover', update.idleMinutesBeforeRollover, 1, 1440)
      : current.idleMinutesBeforeRollover;
  return {
    autoRollover: update.autoRollover ?? current.autoRollover,
    rolloverContextPercent,
    hardContextPercent,
    maxSessionAgeHours,
    idleMinutesBeforeRollover,
  };
}

interface PiModelsFile {
  providers?: Record<string, { baseUrl?: string; apiKey?: string }>;
}

/**
 * Lightweight preflight for local OpenAI-compatible pi providers (`localsparks/*`, `omlx/*`).
 * Returns reachable=true for non-local/hosted runners without adding startup network latency.
 */
export async function probeCopilotProvider(
  target: { runner: string; model: string },
  options: { piModelsPath?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<CopilotProviderProbeResult> {
  if (target.runner !== 'pi') return { reachable: true };
  const slash = target.model.indexOf('/');
  if (slash <= 0) return { reachable: true };
  const provider = target.model.slice(0, slash);
  const modelId = target.model.slice(slash + 1);
  if (provider !== 'localsparks' && provider !== 'omlx') return { reachable: true };

  const piDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), '.pi', 'agent');
  const modelsPath = options.piModelsPath ?? path.join(piDir, 'models.json');
  let baseUrl: string | undefined;
  let apiKey: string | undefined;
  try {
    const parsed = JSON.parse(await readFile(modelsPath, 'utf8')) as PiModelsFile;
    const entry = parsed.providers?.[provider];
    baseUrl = entry?.baseUrl?.trim();
    apiKey = entry?.apiKey?.trim();
  } catch {
    return {
      reachable: false,
      reason: `Pi provider '${provider}' is not configured in ${modelsPath}`,
    };
  }
  if (!baseUrl) {
    return {
      reachable: false,
      reason: `Pi provider '${provider}' has no baseUrl in ${modelsPath}`,
    };
  }

  const modelsUrl = `${baseUrl.replace(/\/+$/, '')}/models`;
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const response = await fetchFn(modelsUrl, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 2_000),
    });
    if (!response.ok) {
      return {
        reachable: false,
        reason: `${provider} endpoint returned HTTP ${response.status}`,
      };
    }
    const payload = (await response.json().catch(() => null)) as {
      data?: Array<{ id?: string }>;
    } | null;
    if (!payload || !Array.isArray(payload.data)) {
      return {
        reachable: false,
        reason: `${provider} /models returned an invalid or empty catalog`,
      };
    }
    const loaded = payload.data.map((item) => item.id).filter(Boolean) as string[];
    if (!loaded.includes(modelId)) {
      return {
        reachable: false,
        reason: `Model '${modelId}' is not loaded on ${provider} (loaded: ${loaded.join(', ') || 'none'})`,
      };
    }
    return { reachable: true };
  } catch (error) {
    return {
      reachable: false,
      reason: `${provider} endpoint unreachable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
export interface CopilotTmuxAdapter {
  listCandidates(session: string): Promise<string[]>;
  kill(session: string): Promise<void>;
}
/** Migration guard only. Existing TUI work stays accessible through explicit Terminal. */
export const localCopilotTmuxAdapter: CopilotTmuxAdapter = {
  async listCandidates(session) {
    try {
      const { stdout } = await execFileAsync('tmux', ['list-sessions', '-F', '#{session_name}']);
      return stdout
        .split('\n')
        .filter((candidate) => candidate === session || candidate.startsWith(`${session}-`))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException & { code?: number }).code === 1) return [];
      throw error;
    }
  },
  async kill(session) {
    if ((await this.listCandidates(session)).includes(session))
      await execFileAsync('tmux', ['kill-session', '-t', `=${session}`]);
  },
};
export function resolveOperatorCheckout(): string {
  return path.resolve(process.env.FARMSLOT_OPERATOR_CHECKOUT?.trim() || farmslotRoot());
}

function formatCliGatewayHost(rawHost: string | undefined): string {
  const trimmed = rawHost?.trim();
  if (!trimmed) return 'localhost';
  const unbracketed = trimmed.replace(/^\[|\]$/gu, '');
  if (!unbracketed || unbracketed === '0.0.0.0' || unbracketed === '::') {
    return 'localhost';
  }
  return unbracketed.includes(':') ? `[${unbracketed}]` : unbracketed;
}

/**
 * Resolve the gateway WebSocket URL Co-Pilot's CLI commands should target.
 * Prefers the gateway's open loopback listener, which works while a remote interface is down, then
 * its actual bound listen address (host + port) when known, normalizing only wildcard bind
 * addresses (`0.0.0.0`, `::`) to `localhost` while preserving explicit loopback (`127.0.0.1`,
 * `::1`) and non-loopback binds verbatim.
 */
export function copilotLocalGatewayUrl(port?: string | number, host?: string): string {
  const snapshot = port === undefined && host === undefined ? getGatewayListenSnapshot() : null;
  const resolvedPort =
    String(snapshot?.port ?? port ?? process.env.GATEWAY_PORT ?? '7777').trim() || '7777';
  const loopback = snapshot?.listeners?.find(
    ({ tls, scope, state }) => !tls && scope === 'loopback' && state === 'listening',
  );
  const resolvedHost = formatCliGatewayHost(
    loopback?.host ?? snapshot?.host ?? host ?? process.env.GATEWAY_HOST,
  );
  return `ws://${resolvedHost}:${resolvedPort}`;
}

/** Non-secret CLI routing environment scoped strictly to Co-Pilot native launches. */
export function copilotCliEnvironment(
  home = currentFarmPaths('gateway').home,
  gatewayUrl = copilotLocalGatewayUrl(),
): Record<string, string> {
  return {
    FARMSLOT_HOME: home,
    FARMSLOT_URL: gatewayUrl,
  };
}

export function resolveCopilotRunner(input?: {
  runner?: string;
  model?: string;
  effort?: string;
}): {
  runner: string;
  model: string;
  effort: string;
} {
  const runner = normalizeRunner(
    input?.runner || process.env.FARMSLOT_COPILOT_RUNNER || DEFAULT_COPILOT_RUNNER,
  );
  if (!isKnownRunner(runner) || !getRunnerDefinition(runner).nativeTransport) {
    throw new Error(`Runner '${runner}' does not support the native Co-Pilot runtime`);
  }
  const model =
    input?.model || process.env.FARMSLOT_COPILOT_MODEL || runnerDefaultModel(runner) || 'unknown';
  if (!getRunnerDefinition(runner).acceptsModel(model)) {
    throw new Error(`Runner '${runner}' does not accept model '${model}'`);
  }
  const effort =
    input?.effort ??
    process.env.FARMSLOT_COPILOT_EFFORT ??
    (runnerSupportsEffort(runner, model, 'low') ? 'low' : 'auto');
  if (!runnerSupportsEffort(runner, model, effort))
    throw new Error(`Runner '${runner}' does not accept effort '${effort}' for '${model}'`);
  return { runner, model, effort };
}
