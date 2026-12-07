import { PREPARE_PHASES, PREPARE_PINNED_KINDS, PREPARE_REQUIREMENTS } from '@farmslot/protocol';

import type { RawProjectPrepareProfile } from './project-runtime-types.js';
import type { RawProjectJson } from './project-types.js';
import { isPlainObject } from './validation-helpers.js';

function validateProfilePhases(phases: unknown, field: string, projectConfig: string): void {
  if (!Array.isArray(phases) || phases.length === 0) {
    throw new Error(`${projectConfig}: ${field}.phases must be a non-empty array`);
  }
  for (const phase of phases) {
    if (!(PREPARE_PHASES as readonly string[]).includes(phase)) {
      throw new Error(
        `${projectConfig}: ${field}.phases contains unknown phase "${phase}" (allowed: ${PREPARE_PHASES.join(', ')})`,
      );
    }
  }
  if (new Set(phases).size !== phases.length) {
    throw new Error(`${projectConfig}: ${field}.phases contains duplicates`);
  }
}

function validateProfileHooks(hooks: unknown, field: string, projectConfig: string): void {
  if (hooks === undefined) return;
  if (!isPlainObject(hooks)) {
    throw new Error(`${projectConfig}: ${field}.hooks must be an object`);
  }
  for (const [hookName, hookCmd] of Object.entries(hooks)) {
    if (typeof hookCmd !== 'string' || !hookCmd.trim()) {
      throw new Error(`${projectConfig}: ${field}.hooks.${hookName} must be a non-empty string`);
    }
  }
}

function validateProfileRequires(
  requires: unknown,
  allowFallback: boolean,
  field: string,
  projectConfig: string,
): void {
  if (requires === undefined) return;
  if (!allowFallback) {
    throw new Error(`${projectConfig}: ${field}.requires is not valid for core prepare`);
  }
  if (!Array.isArray(requires)) {
    throw new Error(`${projectConfig}: ${field}.requires must be an array`);
  }
  for (const requirement of requires) {
    if (!(PREPARE_REQUIREMENTS as readonly string[]).includes(requirement)) {
      throw new Error(
        `${projectConfig}: ${field}.requires contains unknown check "${requirement}" (allowed: ${PREPARE_REQUIREMENTS.join(', ')})`,
      );
    }
  }
  if (new Set(requires).size !== requires.length) {
    throw new Error(`${projectConfig}: ${field}.requires contains duplicates`);
  }
}

function validateProfileFallbackAndPinned(
  profile: RawProjectPrepareProfile,
  profiles: Record<string, RawProjectPrepareProfile>,
  options: { allowFallback: boolean; name?: string },
  field: string,
  projectConfig: string,
): void {
  if (profile.fallback !== undefined) {
    if (!options.allowFallback) {
      throw new Error(`${projectConfig}: ${field}.fallback is not valid for core prepare`);
    }
    if (typeof profile.fallback !== 'string' || !(profile.fallback in profiles)) {
      throw new Error(`${projectConfig}: ${field}.fallback must name an existing profile`);
    }
    if (profile.fallback === options.name) {
      throw new Error(`${projectConfig}: ${field}.fallback must not be itself`);
    }
  }
  if (Array.isArray(profile.requires) && profile.requires.length > 0 && !profile.fallback) {
    throw new Error(`${projectConfig}: ${field} declares requires but no fallback profile`);
  }
  if (profile.pinned_kind !== undefined) {
    if (!options.allowFallback) {
      throw new Error(`${projectConfig}: ${field}.pinned_kind is not valid for core prepare`);
    }
    if (
      typeof profile.pinned_kind !== 'string' ||
      !(PREPARE_PINNED_KINDS as readonly string[]).includes(profile.pinned_kind)
    ) {
      throw new Error(
        `${projectConfig}: ${field}.pinned_kind must be one of: ${PREPARE_PINNED_KINDS.join(', ')}`,
      );
    }
  }
}

function validatePrepareProfile(
  field: string,
  profile: RawProjectPrepareProfile,
  profiles: Record<string, RawProjectPrepareProfile>,
  options: { allowFallback: boolean; name?: string },
  projectConfig: string,
): void {
  if (!isPlainObject(profile)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  if (profile.label !== undefined && typeof profile.label !== 'string') {
    throw new Error(`${projectConfig}: ${field}.label must be a string`);
  }
  if (profile.description !== undefined && typeof profile.description !== 'string') {
    throw new Error(`${projectConfig}: ${field}.description must be a string`);
  }
  validateProfilePhases(profile.phases, field, projectConfig);
  validateProfileHooks(profile.hooks, field, projectConfig);
  validateProfileRequires(profile.requires, options.allowFallback, field, projectConfig);
  validateProfileFallbackAndPinned(profile, profiles, options, field, projectConfig);
}

function assertAcyclicFallbackChains(
  profiles: Record<string, RawProjectPrepareProfile>,
  projectConfig: string,
): void {
  // Fallback chains must terminate. requires⇒fallback guarantees every chain
  // keeps extending until a profile with no requires; only a cycle violates that.
  for (const name of Object.keys(profiles)) {
    const seen = new Set<string>([name]);
    let current = profiles[name].fallback;
    while (current) {
      if (seen.has(current)) {
        throw new Error(
          `${projectConfig}: prepare.profiles fallback chain from "${name}" contains a cycle at "${current}"`,
        );
      }
      seen.add(current);
      current = profiles[current].fallback;
    }
  }
}

function validatePinnedProfileList(
  field: string,
  list: unknown,
  profiles: Record<string, RawProjectPrepareProfile>,
  projectConfig: string,
): void {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`${projectConfig}: ${field} must be a non-empty array`);
  }
  if (new Set(list).size !== list.length) {
    throw new Error(`${projectConfig}: ${field} contains duplicates`);
  }
  for (const name of list) {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(profiles, name)) {
      throw new Error(`${projectConfig}: ${field} names unknown profile "${String(name)}"`);
    }
    if (!profiles[name].pinned_kind) {
      throw new Error(`${projectConfig}: ${field} lists "${name}", which declares no pinned_kind`);
    }
  }
}

/**
 * `prepare.pinned_profiles`: a pinned comparison run selects strictly from these, so
 * every entry must be a profile that declares what it installs (`pinned_kind`);
 * otherwise a profile with no `requires` would pass strict selection vacuously.
 */
function validatePinnedProfiles(
  projectJson: RawProjectJson,
  profiles: Record<string, RawProjectPrepareProfile>,
  projectConfig: string,
): void {
  const pinned = projectJson.prepare?.pinned_profiles;
  if (pinned === undefined) return;
  if (Array.isArray(pinned)) {
    validatePinnedProfileList('prepare.pinned_profiles', pinned, profiles, projectConfig);
    return;
  }
  if (!pinned || typeof pinned !== 'object') {
    throw new Error(
      `${projectConfig}: prepare.pinned_profiles must be an array or an object keyed by platform`,
    );
  }
  const platforms = Object.keys(pinned);
  if (platforms.length === 0) {
    throw new Error(`${projectConfig}: prepare.pinned_profiles must name at least one platform`);
  }
  for (const platform of platforms) {
    if (
      projectJson.platforms &&
      !Object.prototype.hasOwnProperty.call(projectJson.platforms, platform)
    ) {
      throw new Error(
        `${projectConfig}: prepare.pinned_profiles.${platform} is not a platform of this project`,
      );
    }
    validatePinnedProfileList(
      `prepare.pinned_profiles.${platform}`,
      pinned[platform],
      profiles,
      projectConfig,
    );
  }
}

export function validatePrepareConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.prepare;
  if (!cfg) return;
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: prepare must be an object`);
  }
  const profiles = cfg.profiles ?? {};
  if (!isPlainObject(profiles)) {
    throw new Error(`${projectConfig}: prepare.profiles must be an object`);
  }
  const profileNames = Object.keys(profiles);
  if (!cfg.core && profileNames.length === 0) {
    throw new Error(`${projectConfig}: prepare must define core or at least one profile`);
  }
  if (cfg.core) {
    validatePrepareProfile(
      'prepare.core',
      cfg.core,
      profiles,
      { allowFallback: false },
      projectConfig,
    );
    if (Object.prototype.hasOwnProperty.call(profiles, 'core')) {
      throw new Error(
        `${projectConfig}: prepare.profiles must not define reserved profile "core" when prepare.core exists`,
      );
    }
  }
  for (const [name, profile] of Object.entries(profiles)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error(`${projectConfig}: prepare.profiles key "${name}" is invalid`);
    }
    validatePrepareProfile(
      `prepare.profiles.${name}`,
      profile,
      profiles,
      { allowFallback: true, name },
      projectConfig,
    );
  }
  assertAcyclicFallbackChains(profiles, projectConfig);
  if (
    cfg.default !== undefined &&
    (typeof cfg.default !== 'string' || !(cfg.default in profiles))
  ) {
    throw new Error(`${projectConfig}: prepare.default must name an existing profile`);
  }
  validatePinnedProfiles(projectJson, profiles, projectConfig);
  if (
    cfg.compatibility_profile !== undefined &&
    (typeof cfg.compatibility_profile !== 'string' || !(cfg.compatibility_profile in profiles))
  ) {
    throw new Error(
      `${projectConfig}: prepare.compatibility_profile must name an existing profile`,
    );
  }
}
