import fs from 'node:fs';

export const PI_EXTENSION_PROFILE_ID = 'pi-farmslot-v1' as const;
export const SUBAGENT_ENV_VAR = 'FARMSLOT_PI_SUBAGENT' as const;
export const SUBAGENT_DEPTH_ENV_VAR = 'FARMSLOT_PI_SUBAGENT_DEPTH' as const;
export const SUBAGENT_FLAG_NAME = 'farmslot-subagent' as const;
export const MAX_SUBAGENT_DEPTH = 1;

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).version === 'string'
    ) {
      return (parsed as Record<string, unknown>).version as string;
    }
  } catch {
    // Fall back when package.json cannot be read.
  }
  return '0.1.0';
}

export const PI_EXTENSION_VERSION: string = readPackageVersion();

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export interface PiExtensionCapabilities {
  compactionTaskAnchor: true;
  structuredTaskStatus: true;
  structuredMark: true;
  boundedExploreSubagent: boolean;
}

export interface PiExtensionResolvedProfile {
  id: typeof PI_EXTENSION_PROFILE_ID;
  harnessProfile: typeof PI_EXTENSION_PROFILE_ID;
  variant: 'pi-farmslot-v1' | 'pi-farmslot-v1+subagent';
  version: string;
  capabilities: PiExtensionCapabilities;
}

export function currentSubagentDepth(env: EnvRecord = process.env): number {
  const raw = env[SUBAGENT_DEPTH_ENV_VAR]?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

function parseTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * Bounded read-only explore subagent is strictly OFF by default.
 * It activates only when explicitly opted in via `FARMSLOT_PI_SUBAGENT=1`
 * (or the `--farmslot-subagent` CLI flag) AND depth is below `MAX_SUBAGENT_DEPTH`.
 */
export function isSubagentEnabled(env: EnvRecord = process.env, flagEnabled = false): boolean {
  if (currentSubagentDepth(env) >= MAX_SUBAGENT_DEPTH) return false;
  return flagEnabled === true || parseTruthyEnvFlag(env[SUBAGENT_ENV_VAR]);
}

export function resolvePiExtensionCapabilities(
  env: EnvRecord = process.env,
  flagEnabled = false,
): PiExtensionCapabilities {
  return {
    compactionTaskAnchor: true,
    structuredTaskStatus: true,
    structuredMark: true,
    boundedExploreSubagent: isSubagentEnabled(env, flagEnabled),
  };
}

export function resolvePiExtensionProfile(
  env: EnvRecord = process.env,
  flagEnabled = false,
): PiExtensionResolvedProfile {
  const capabilities = resolvePiExtensionCapabilities(env, flagEnabled);
  return {
    id: PI_EXTENSION_PROFILE_ID,
    harnessProfile: PI_EXTENSION_PROFILE_ID,
    variant: capabilities.boundedExploreSubagent
      ? 'pi-farmslot-v1+subagent'
      : PI_EXTENSION_PROFILE_ID,
    version: PI_EXTENSION_VERSION,
    capabilities,
  };
}

export const PI_EXTENSION_PROFILE = {
  id: PI_EXTENSION_PROFILE_ID,
  harnessProfile: PI_EXTENSION_PROFILE_ID,
  version: PI_EXTENSION_VERSION,
  subagentEnvVar: SUBAGENT_ENV_VAR,
  subagentFlagName: SUBAGENT_FLAG_NAME,
  capabilities: resolvePiExtensionCapabilities,
} as const;
