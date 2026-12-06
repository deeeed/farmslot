import {
  type FeatureFlagId,
  type FeatureFlagOverrides,
  type FeatureFlagsMap,
  resolveFeatureFlags,
  sanitizeFeatureFlagOverrides,
} from '@farmslot/protocol';

export const FEATURE_FLAGS_STORAGE_KEY = 'farmslot:feature-flags:v1';

export type PendingFeatureFlagMutation =
  | { kind: 'set'; id: FeatureFlagId; enabled: boolean }
  | { kind: 'reset' };

export interface ParsedFeatureFlagsStorage {
  readonly overrides: FeatureFlagOverrides;
  readonly corrupt: boolean;
}

export function parseFeatureFlagsStorage(raw: string | null): ParsedFeatureFlagsStorage {
  if (raw === null || raw.trim() === '') {
    return { overrides: {}, corrupt: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { overrides: {}, corrupt: true };
    }
    return {
      overrides: sanitizeFeatureFlagOverrides(parsed),
      corrupt: false,
    };
  } catch (error: unknown) {
    console.warn('[feature-flags] malformed stored overrides JSON:', error);
    return { overrides: {}, corrupt: true };
  }
}

export function applyPendingFeatureFlagMutation(
  overrides: Readonly<FeatureFlagOverrides>,
  mutation: PendingFeatureFlagMutation,
): FeatureFlagOverrides {
  switch (mutation.kind) {
    case 'set':
      return {
        ...overrides,
        [mutation.id]: Boolean(mutation.enabled),
      };
    case 'reset':
      return {};
  }
}

export function computeEffectiveFeatureFlags(
  localOverrides: Readonly<FeatureFlagOverrides>,
  remoteOverrides: Readonly<FeatureFlagOverrides>,
): FeatureFlagsMap {
  return resolveFeatureFlags({ localOverrides, remoteOverrides });
}

export function hasLocalFeatureFlagOverrides(overrides: Readonly<FeatureFlagOverrides>): boolean {
  return Object.keys(overrides).length > 0;
}
