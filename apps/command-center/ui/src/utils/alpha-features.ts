import {
  isDevLaunch,
  isFeatureEnabled,
  LEGACY_ALPHA_FEATURES_CHANGED,
  LEGACY_ALPHA_FEATURES_STORAGE_KEY,
  setFeatureFlagOverride,
} from './feature-flags.js';

// Backwards-compatible shim backed by centralized feature flags (`alphaFeatures`).
export const ALPHA_FEATURES_STORAGE_KEY = LEGACY_ALPHA_FEATURES_STORAGE_KEY;
export const ALPHA_FEATURES_CHANGED = LEGACY_ALPHA_FEATURES_CHANGED;
export { isDevLaunch };

export function resolveAlphaFeaturesEnabled(
  storedValue: string | null,
  devDefault: boolean,
): boolean {
  if (storedValue === 'true') return true;
  if (storedValue === 'false') return false;
  return devDefault;
}

export function getAlphaFeaturesEnabled(): boolean {
  return isFeatureEnabled('alphaFeatures');
}

export function setAlphaFeaturesEnabled(enabled: boolean): void {
  setFeatureFlagOverride('alphaFeatures', enabled);
}
