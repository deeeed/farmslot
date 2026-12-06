import {
  type FeatureFlagId,
  type FeatureFlagOverrides,
  type FeatureFlagsMap,
  resolveFeatureFlags,
  sanitizeFeatureFlagOverrides,
} from '@farmslot/protocol';

import { safeLsGet, safeLsRemove, safeLsSet } from './storage.js';

export const FEATURE_FLAGS_STORAGE_KEY = 'farmslot.featureFlags.v1';
export const FEATURE_FLAGS_CHANGED = 'farmslot-feature-flags-changed';

export const LEGACY_ALPHA_FEATURES_STORAGE_KEY = 'farmslot:alpha-features';
export const LEGACY_ALPHA_FEATURES_CHANGED = 'farmslot-alpha-features-changed';

export interface FeatureFlagsChangedDetail {
  readonly flags: FeatureFlagsMap;
  readonly overrides: FeatureFlagOverrides;
}

let remoteFeatureFlagOverrides: FeatureFlagOverrides = {};

export function isDevLaunch(): boolean {
  return Boolean((import.meta as { env?: Record<string, unknown> }).env?.DEV);
}

function surfaceDefaultOverrides(): FeatureFlagOverrides | undefined {
  // Preserve pre-existing Vite dev behavior: alpha screens default to visible on dev servers
  // unless explicitly overridden locally or remotely.
  return isDevLaunch() ? { alphaFeatures: true } : undefined;
}

function parseLegacyAlphaOverride(raw: string | null): boolean | undefined {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

function readStoredLocalOverrides(): FeatureFlagOverrides {
  const raw = safeLsGet(FEATURE_FLAGS_STORAGE_KEY);
  let stored: FeatureFlagOverrides = {};
  if (raw) {
    try {
      stored = sanitizeFeatureFlagOverrides(JSON.parse(raw));
    } catch (error) {
      // Corrupt browser localStorage must never crash Command Center boot; fall back to defaults until overwritten.
      console.warn('[feature-flags] ignoring malformed localStorage overrides:', error);
    }
  }

  // Seamless one-way migration: if no v1 alphaFeatures override exists yet, honor the legacy key.
  if (stored.alphaFeatures === undefined) {
    const legacyAlpha = parseLegacyAlphaOverride(safeLsGet(LEGACY_ALPHA_FEATURES_STORAGE_KEY));
    if (legacyAlpha !== undefined) {
      stored = { ...stored, alphaFeatures: legacyAlpha };
    }
  }

  return stored;
}

function dispatchFeatureFlagsChanged(
  flags: FeatureFlagsMap,
  overrides: FeatureFlagOverrides,
): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(
    new CustomEvent<FeatureFlagsChangedDetail>(FEATURE_FLAGS_CHANGED, {
      detail: { flags, overrides },
    }),
  );
  window.dispatchEvent(
    new CustomEvent<{ enabled: boolean }>(LEGACY_ALPHA_FEATURES_CHANGED, {
      detail: { enabled: flags.alphaFeatures },
    }),
  );
}

export function getFeatureFlagOverrides(): FeatureFlagOverrides {
  return readStoredLocalOverrides();
}

export function getRemoteFeatureFlagOverrides(): FeatureFlagOverrides {
  return { ...remoteFeatureFlagOverrides };
}

function resolveCurrentFlags(localOverrides: FeatureFlagOverrides): FeatureFlagsMap {
  return resolveFeatureFlags({
    localOverrides,
    remoteOverrides: remoteFeatureFlagOverrides,
    defaultOverrides: surfaceDefaultOverrides(),
  });
}

export function setRemoteFeatureFlagOverrides(overrides: unknown): FeatureFlagsMap {
  remoteFeatureFlagOverrides = sanitizeFeatureFlagOverrides(overrides);
  const localOverrides = readStoredLocalOverrides();
  const flags = resolveCurrentFlags(localOverrides);
  dispatchFeatureFlagsChanged(flags, localOverrides);
  return flags;
}

export function getFeatureFlags(): FeatureFlagsMap {
  return resolveCurrentFlags(readStoredLocalOverrides());
}

export function isFeatureEnabled(id: FeatureFlagId): boolean {
  return getFeatureFlags()[id];
}

export function setFeatureFlagOverride(id: FeatureFlagId, enabled: boolean): FeatureFlagsMap {
  const nextOverrides: FeatureFlagOverrides = {
    ...readStoredLocalOverrides(),
    [id]: Boolean(enabled),
  };
  safeLsSet(FEATURE_FLAGS_STORAGE_KEY, JSON.stringify(nextOverrides));
  if (id === 'alphaFeatures') {
    safeLsSet(LEGACY_ALPHA_FEATURES_STORAGE_KEY, String(Boolean(enabled)));
  }
  const flags = resolveCurrentFlags(nextOverrides);
  dispatchFeatureFlagsChanged(flags, nextOverrides);
  return flags;
}

export function resetFeatureFlagOverrides(): FeatureFlagsMap {
  safeLsRemove(FEATURE_FLAGS_STORAGE_KEY);
  safeLsRemove(LEGACY_ALPHA_FEATURES_STORAGE_KEY);
  const flags = resolveCurrentFlags({});
  dispatchFeatureFlagsChanged(flags, {});
  return flags;
}
