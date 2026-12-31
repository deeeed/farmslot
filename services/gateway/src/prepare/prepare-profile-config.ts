// prepare/prepare-profile-config.ts — pure prepare profile resolution & hook expansion (ADR-037)

import {
  INTERACTIVE_PREPARE_PROFILE,
  PREPARE_PHASES,
  type PreparePhase,
  type PrepareRequirement,
} from '@farmslot/protocol';

import {
  expandHook,
  expandTemplate,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
} from '../core/index.js';

export interface ResolvedPrepareProfile {
  name: string;
  label?: string;
  phases: Set<PreparePhase>;
  hooks: Record<string, string>;
  requires: PrepareRequirement[];
  fallback?: string;
}

export interface PrepareProfileFallback {
  from: string;
  to: string;
  reason: string;
}

export interface PrepareProfileSelection {
  profile: ResolvedPrepareProfile;
  fallbacks: PrepareProfileFallback[];
}

export function expandPrepareProfileHook(
  hookName: string,
  profile: ResolvedPrepareProfile | undefined,
  projectJson: RawProjectJson,
  vars: SlotVars,
  projectVars?: ProjectVars,
): string {
  const override = profile?.hooks[hookName];
  return override
    ? expandTemplate(override, vars, projectVars)
    : expandHook(hookName, projectJson, vars, projectVars);
}

export const BLIND_REVIEW_PROFILE = 'blind-review';

/**
 * Built in, for a blind review trial: its worker only reads the checkout the git phase isolates,
 * with the JS dependencies that checkout locks instead of an earlier run's.
 */
export function blindReviewPrepareProfile(): ResolvedPrepareProfile {
  return {
    name: BLIND_REVIEW_PROFILE,
    phases: new Set<PreparePhase>(['git', 'deps']),
    hooks: {},
    requires: [],
  };
}

/** Built in, for a lead-driven run (ADR-088): a clean checkout and nothing else. */
function interactivePrepareProfile(): ResolvedPrepareProfile {
  return {
    name: INTERACTIVE_PREPARE_PROFILE,
    phases: new Set<PreparePhase>(['git']),
    hooks: {},
    requires: [],
  };
}

const IMPLICIT_FULL = 'full';
export const CORE_PROFILE = 'core';

export function configuredPrepareProfileNames(projectJson: RawProjectJson): string[] {
  return [
    ...(projectJson.prepare?.core ? [CORE_PROFILE] : []),
    ...Object.keys(projectJson.prepare?.profiles ?? {}),
  ];
}

type RawProfiles = NonNullable<NonNullable<RawProjectJson['prepare']>['profiles']>;

function materialize(name: string, raw: RawProfiles[string]): ResolvedPrepareProfile {
  return {
    name,
    ...(raw.label ? { label: raw.label } : {}),
    phases: new Set((raw.phases ?? []) as PreparePhase[]),
    hooks: raw.hooks ?? {},
    requires: (raw.requires ?? []) as PrepareRequirement[],
    ...(raw.fallback ? { fallback: raw.fallback } : {}),
  };
}

function implicitFullProfile(): ResolvedPrepareProfile {
  return { name: IMPLICIT_FULL, phases: new Set(PREPARE_PHASES), hooks: {}, requires: [] };
}

function configuredCoreProfile(projectJson: RawProjectJson): ResolvedPrepareProfile | undefined {
  const core = projectJson.prepare?.core;
  return core ? materialize(CORE_PROFILE, core) : undefined;
}

/**
 * Resolve the starting profile for a prepare run: explicit request → configured
 * core → legacy prepare.default → a profile literally named "full" → implicit
 * built-in full when the project has not migrated yet. `compatibility` is a
 * stable alias for prepare.compatibility_profile.
 *
 * projectJson is assumed validated by validatePrepareConfig (loadProjectVars).
 */
export function resolvePrepareProfile(
  projectJson: RawProjectJson,
  requested?: string,
): ResolvedPrepareProfile {
  const core = configuredCoreProfile(projectJson);
  const profiles = projectJson.prepare?.profiles;
  const requestedName =
    requested === 'compatibility' && projectJson.prepare?.compatibility_profile
      ? projectJson.prepare?.compatibility_profile
      : requested;
  if (!requestedName && core) return core;
  if (requestedName === CORE_PROFILE && core) return core;
  if (requestedName === INTERACTIVE_PREPARE_PROFILE && !profiles?.[INTERACTIVE_PREPARE_PROFILE])
    return interactivePrepareProfile();
  if (!profiles) {
    if (requestedName && requestedName !== IMPLICIT_FULL) {
      throw new Error(
        `Project defines no prepare profiles; cannot select profile '${requestedName}'`,
      );
    }
    return implicitFullProfile();
  }
  const name = requestedName || projectJson.prepare?.default || IMPLICIT_FULL;
  const raw = profiles[name];
  if (!raw) {
    throw new Error(
      `Unknown prepare profile '${name}' (available: ${Object.keys(profiles).join(', ')})`,
    );
  }
  return materialize(name, raw);
}
