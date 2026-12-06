import {
  PREPARE_PHASES,
  PREPARE_PINNED_KINDS,
  PREPARE_REQUIREMENTS,
  type PreparePhase,
  type PrepareRequirement,
  type ProjectConfig,
} from '@farmslot/protocol';

import type {
  RawProjectPrepareConfig,
  RawProjectPrepareCore,
  RawProjectPrepareProfile,
} from './project-runtime-types.js';
import { isPlainObject } from './validation-helpers.js';

function filterValidPreparePhases(rawPhases: unknown): PreparePhase[] {
  if (!Array.isArray(rawPhases)) return [];
  return rawPhases.filter((phase): phase is PreparePhase =>
    (PREPARE_PHASES as readonly string[]).includes(String(phase)),
  );
}

function normalizePrepareProfile(
  name: string,
  profile: RawProjectPrepareProfile,
  projectName?: string,
): NonNullable<NonNullable<ProjectConfig['prepare']>['profiles']>[string] | undefined {
  if (!isPlainObject(profile)) return undefined;
  const phases = filterValidPreparePhases(profile.phases);
  if (phases.length === 0) {
    // The fleet-status read path is lenient (unlike validatePrepareConfig in
    // loadProjectVars) — surface the drop so a phase typo doesn't just make
    // profile pills vanish from the wizard with no feedback.
    console.warn(
      `[config] project ${projectName ?? '<unknown>'}: prepare.profiles.${name} has no valid phases, skipping`,
    );
    return undefined;
  }
  const pinnedKind = PREPARE_PINNED_KINDS.find((kind) => kind === profile.pinned_kind);
  return {
    phases,
    ...(typeof profile.label === 'string' ? { label: profile.label } : {}),
    ...(typeof profile.description === 'string' ? { description: profile.description } : {}),
    ...(isPlainObject(profile.hooks) ? { hooks: profile.hooks } : {}),
    ...(Array.isArray(profile.requires)
      ? {
          requires: profile.requires.filter((req): req is PrepareRequirement =>
            (PREPARE_REQUIREMENTS as readonly string[]).includes(String(req)),
          ),
        }
      : {}),
    ...(typeof profile.fallback === 'string' ? { fallback: profile.fallback } : {}),
    ...(pinnedKind ? { pinnedKind } : {}),
  };
}

function normalizePrepareCore(
  profile: RawProjectPrepareCore | undefined,
): NonNullable<ProjectConfig['prepare']>['core'] | undefined {
  if (!isPlainObject(profile)) return undefined;
  const phases = filterValidPreparePhases(profile.phases);
  if (phases.length === 0) return undefined;
  return {
    phases,
    ...(typeof profile.label === 'string' ? { label: profile.label } : {}),
    ...(typeof profile.description === 'string' ? { description: profile.description } : {}),
    ...(isPlainObject(profile.hooks) ? { hooks: profile.hooks } : {}),
  };
}

function normalizePinnedProfiles(
  raw: RawProjectPrepareConfig['pinned_profiles'],
): Pick<NonNullable<ProjectConfig['prepare']>, 'pinnedProfiles'> {
  const names = (list: unknown): string[] | undefined =>
    Array.isArray(list)
      ? list.filter((name): name is string => typeof name === 'string')
      : undefined;
  if (Array.isArray(raw)) return { pinnedProfiles: names(raw) ?? [] };
  if (!raw || typeof raw !== 'object') return {};
  const perPlatform: Record<string, string[]> = {};
  for (const [platform, list] of Object.entries(raw)) {
    const listed = names(list);
    if (listed) perPlatform[platform] = listed;
  }
  return { pinnedProfiles: perPlatform };
}

export function normalizeRawProjectPrepare(
  raw: RawProjectPrepareConfig | undefined,
  projectName?: string,
): ProjectConfig['prepare'] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const profiles: NonNullable<NonNullable<ProjectConfig['prepare']>['profiles']> = {};
  for (const [name, profile] of Object.entries(raw.profiles ?? {})) {
    const normalized = normalizePrepareProfile(name, profile, projectName);
    if (normalized) profiles[name] = normalized;
  }
  const core = normalizePrepareCore(raw.core);
  if (!core && Object.keys(profiles).length === 0) return undefined;
  return {
    ...(core ? { core } : {}),
    ...(typeof raw.compatibility_profile === 'string'
      ? { compatibilityProfile: raw.compatibility_profile }
      : {}),
    ...(typeof raw.default === 'string' ? { default: raw.default } : {}),
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
    ...normalizePinnedProfiles(raw.pinned_profiles),
  };
}
