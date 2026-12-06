export type FeatureFlagId = 'copilot' | 'copilotOverlay' | 'devices' | 'drops' | 'alphaFeatures';

export type FeatureFlagSurface = 'command-center' | 'companion';

export type FeatureFlagCategory = 'orchestration' | 'workspace' | 'experimental';

export interface FeatureFlagDefinition {
  readonly id: FeatureFlagId;
  readonly label: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
  readonly surfaces: readonly FeatureFlagSurface[];
  readonly dependsOn?: readonly FeatureFlagId[];
  readonly category: FeatureFlagCategory;
}

export type FeatureFlagsMap = Record<FeatureFlagId, boolean>;

export type FeatureFlagOverrides = Partial<Record<FeatureFlagId, boolean>>;

export interface ResolveFeatureFlagsInput {
  readonly localOverrides?: FeatureFlagOverrides | null;
  readonly remoteOverrides?: FeatureFlagOverrides | null;
  /** Optional surface-level default overrides (e.g. dev-server defaults), applied below remote/local overrides. */
  readonly defaultOverrides?: FeatureFlagOverrides | null;
}

export interface FeatureFlagDependencyBlocker {
  readonly id: FeatureFlagId;
  readonly label: string;
}

export const FEATURE_FLAG_DEFINITIONS: Readonly<Record<FeatureFlagId, FeatureFlagDefinition>> = {
  copilot: {
    id: 'copilot',
    label: 'Co-Pilot',
    description: 'AI orchestrator tab, quick-ask handoffs, and Co-Pilot navigation',
    defaultEnabled: true,
    surfaces: ['command-center', 'companion'],
    category: 'orchestration',
  },
  copilotOverlay: {
    id: 'copilotOverlay',
    label: 'Co-Pilot Overlay',
    description: 'Floating Co-Pilot modal overlay from any screen (⌘J / quick-action button)',
    defaultEnabled: true,
    surfaces: ['command-center', 'companion'],
    dependsOn: ['copilot'],
    category: 'orchestration',
  },
  devices: {
    id: 'devices',
    label: 'Devices',
    description: 'Physical device and simulator grid in Command Center',
    defaultEnabled: true,
    surfaces: ['command-center'],
    category: 'workspace',
  },
  drops: {
    id: 'drops',
    label: 'Drops',
    description: 'Shared HTML boards, markdown specs, links, and snippets hub',
    defaultEnabled: true,
    surfaces: ['command-center', 'companion'],
    category: 'workspace',
  },
  alphaFeatures: {
    id: 'alphaFeatures',
    label: 'Alpha & experimental screens',
    description: 'Evals, Intelligence, Analytics, Finetune, Roadmap, Backlog, and Graphs',
    defaultEnabled: false,
    surfaces: ['command-center'],
    category: 'experimental',
  },
};

export const FEATURE_FLAG_IDS: readonly FeatureFlagId[] = [
  'copilot',
  'copilotOverlay',
  'devices',
  'drops',
  'alphaFeatures',
];

const FEATURE_FLAG_ID_SET: ReadonlySet<string> = new Set<string>(FEATURE_FLAG_IDS);

export function isFeatureFlagId(value: unknown): value is FeatureFlagId {
  return typeof value === 'string' && FEATURE_FLAG_ID_SET.has(value);
}

export function getFeatureFlagDefinition(id: FeatureFlagId): FeatureFlagDefinition {
  return FEATURE_FLAG_DEFINITIONS[id];
}

export function listFeatureFlagsForSurface(
  surface: FeatureFlagSurface,
): readonly FeatureFlagDefinition[] {
  return FEATURE_FLAG_IDS.map((id) => FEATURE_FLAG_DEFINITIONS[id]).filter((definition) =>
    definition.surfaces.includes(surface),
  );
}

export function sanitizeFeatureFlagOverrides(raw: unknown): FeatureFlagOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const sanitized: FeatureFlagOverrides = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isFeatureFlagId(key) && typeof value === 'boolean') {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export function resolveFeatureFlags(input: ResolveFeatureFlagsInput = {}): FeatureFlagsMap {
  const local = sanitizeFeatureFlagOverrides(input.localOverrides);
  const remote = sanitizeFeatureFlagOverrides(input.remoteOverrides);
  const defaults = sanitizeFeatureFlagOverrides(input.defaultOverrides);

  const resolved: FeatureFlagsMap = {
    copilot: FEATURE_FLAG_DEFINITIONS.copilot.defaultEnabled,
    copilotOverlay: FEATURE_FLAG_DEFINITIONS.copilotOverlay.defaultEnabled,
    devices: FEATURE_FLAG_DEFINITIONS.devices.defaultEnabled,
    drops: FEATURE_FLAG_DEFINITIONS.drops.defaultEnabled,
    alphaFeatures: FEATURE_FLAG_DEFINITIONS.alphaFeatures.defaultEnabled,
  };

  for (const id of FEATURE_FLAG_IDS) {
    if (typeof local[id] === 'boolean') {
      resolved[id] = local[id];
    } else if (typeof remote[id] === 'boolean') {
      resolved[id] = remote[id];
    } else if (typeof defaults[id] === 'boolean') {
      resolved[id] = defaults[id];
    } else {
      resolved[id] = FEATURE_FLAG_DEFINITIONS[id].defaultEnabled;
    }
  }

  // Enforce dependsOn transitively (bounded by flag count so malformed graphs can never loop).
  for (let pass = 0; pass < FEATURE_FLAG_IDS.length; pass += 1) {
    let changed = false;
    for (const id of FEATURE_FLAG_IDS) {
      if (!resolved[id]) continue;
      const dependencies = FEATURE_FLAG_DEFINITIONS[id].dependsOn;
      if (!dependencies?.length) continue;
      if (dependencies.some((dependencyId) => !resolved[dependencyId])) {
        resolved[id] = false;
        changed = true;
      }
    }
    if (!changed) break;
  }

  return resolved;
}

export function defaultFeatureFlags(): FeatureFlagsMap {
  return resolveFeatureFlags();
}

export function isFeatureFlagBlockedByDependency(
  flags: Readonly<FeatureFlagsMap>,
  id: FeatureFlagId,
): FeatureFlagDependencyBlocker | null {
  const dependencies = FEATURE_FLAG_DEFINITIONS[id].dependsOn;
  if (!dependencies?.length) return null;
  for (const dependencyId of dependencies) {
    if (!flags[dependencyId]) {
      const dependencyDef = FEATURE_FLAG_DEFINITIONS[dependencyId];
      return {
        id: dependencyDef.id,
        label: dependencyDef.label,
      };
    }
  }
  return null;
}
