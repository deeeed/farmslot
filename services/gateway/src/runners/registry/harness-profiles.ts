import { readFileSync } from 'node:fs';

import {
  BUILT_IN_HARNESS_PROFILES,
  builtInHarnessProfilesForRunner,
  findBuiltInHarnessProfile,
  type HarnessProfile,
  isPiFarmslotHarnessProfileId,
  normalizeHarnessProfileId,
  normalizeRunner,
  PI_FARMSLOT_V1_HARNESS_PROFILE_ID,
  PI_STOCK_HARNESS_PROFILE_ID,
} from '@farmslot/protocol';

import { getRunnerDefinition, isKnownRunner } from './definitions.js';
import type { ResolveHarnessProfileOptions, RunnerDefinition } from './types.js';

function readWorkspacePiExtensionVersion(): string {
  try {
    const raw = readFileSync(
      new URL('../../../../../packages/pi-extension/package.json', import.meta.url),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).version === 'string' &&
      ((parsed as Record<string, unknown>).version as string).trim().length > 0
    ) {
      return ((parsed as Record<string, unknown>).version as string).trim();
    }
    return '0.1.0';
  } catch {
    // Fall back when the workspace package manifest cannot be read.
    return '0.1.0';
  }
}

export const PI_FARMSLOT_EXTENSION_VERSION: string = readWorkspacePiExtensionVersion();

function cloneHarnessProfile(
  profile: HarnessProfile,
  definition?: RunnerDefinition,
): HarnessProfile {
  const builtInDescription = findBuiltInHarnessProfile(profile.id)?.description;
  const description = profile.description ?? builtInDescription;
  return {
    id: profile.id,
    runner: profile.runner,
    label: profile.label,
    ...(description !== undefined ? { description } : {}),
    ...(profile.extensionVersion !== undefined
      ? { extensionVersion: profile.extensionVersion }
      : {}),
    capabilities: {
      ...profile.capabilities,
      ...(definition ? { nativeChat: Boolean(definition.nativeTransport) } : {}),
    },
  };
}

function isPiFarmslotExtensionActive(opts: ResolveHarnessProfileOptions | undefined): boolean {
  const requestedId = normalizeHarnessProfileId(opts?.harnessProfileId);
  if (requestedId === PI_STOCK_HARNESS_PROFILE_ID) return false;
  if (isPiFarmslotHarnessProfileId(requestedId)) return true;
  return opts?.piExtensionActive === true;
}

/**
 * Resolve the deterministic harness capability snapshot for a runner from the
 * registry definition and any active launch-adapter extension state.
 * Never infers unwired capabilities from ambient environment variables.
 */
export function resolveHarnessProfile(
  runner: string | null | undefined,
  opts?: ResolveHarnessProfileOptions,
): HarnessProfile {
  const normalized = normalizeRunner(runner);
  const definition = isKnownRunner(normalized) ? getRunnerDefinition(normalized) : undefined;
  if (normalized === 'pi' && isPiFarmslotExtensionActive(opts)) {
    const profileId = PI_FARMSLOT_V1_HARNESS_PROFILE_ID;
    const builtIn = findBuiltInHarnessProfile(profileId);
    const version = opts?.piExtensionVersion?.trim() || PI_FARMSLOT_EXTENSION_VERSION;
    const supportsPlanMode = definition?.nativeChoices?.modes.includes('plan') ?? false;
    return {
      id: profileId,
      runner: 'pi',
      label: builtIn?.label ?? 'Pi (Farmslot v1)',
      ...(builtIn?.description ? { description: builtIn.description } : {}),
      extensionVersion: version,
      capabilities: {
        subagents: false,
        planMode: supportsPlanMode,
        compactionGuard: true,
        structuredTools: true,
        mcp: false,
        nativeChat: Boolean(definition?.nativeTransport),
        ...opts?.capabilities,
      },
    };
  }
  if (definition?.harnessProfile) {
    const cloned = cloneHarnessProfile(definition.harnessProfile, definition);
    return opts?.capabilities
      ? { ...cloned, capabilities: { ...cloned.capabilities, ...opts.capabilities } }
      : cloned;
  }
  return {
    id: `${normalized}-custom`,
    runner: normalized,
    label: normalized,
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: Boolean(definition?.nativeTransport),
      ...opts?.capabilities,
    },
  };
}

/** List built-in harness profiles for a specific runner (or across all runners when omitted). */
export function listHarnessProfiles(runner?: string | null): HarnessProfile[] {
  const profiles = runner?.trim()
    ? builtInHarnessProfilesForRunner(runner)
    : [...BUILT_IN_HARNESS_PROFILES];
  return profiles.map((profile) =>
    resolveHarnessProfile(profile.runner, { harnessProfileId: profile.id }),
  );
}

/**
 * Validate and resolve an explicit `harnessProfile` id requested by `run.create` or a session.
 * Rejects unknown profile ids and runner/profile mismatches fail-closed.
 */
export function resolveRequestedHarnessProfile(
  runner: string | null | undefined,
  requestedProfileId: string | null | undefined,
): { runner: string; profile: HarnessProfile } | undefined {
  if (requestedProfileId === undefined || requestedProfileId === null) return undefined;
  if (typeof requestedProfileId !== 'string' || !requestedProfileId.trim()) {
    throw new Error('harnessProfile must be a non-empty built-in harness profile id');
  }
  const builtIn = findBuiltInHarnessProfile(requestedProfileId);
  if (!builtIn) {
    const allowed = BUILT_IN_HARNESS_PROFILES.map((profile) => profile.id).join(', ');
    throw new Error(
      `Unknown harnessProfile '${requestedProfileId.trim()}'. Known profiles: ${allowed}`,
    );
  }
  const explicitRunner = runner?.trim() ? normalizeRunner(runner) : null;
  if (explicitRunner && explicitRunner !== builtIn.runner) {
    throw new Error(
      `harnessProfile '${builtIn.id}' requires runner '${builtIn.runner}', got '${explicitRunner}'`,
    );
  }
  return {
    runner: builtIn.runner,
    profile: resolveHarnessProfile(builtIn.runner, { harnessProfileId: builtIn.id }),
  };
}
