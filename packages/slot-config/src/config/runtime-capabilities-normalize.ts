import {
  isRuntimeCapabilityClaimScope,
  type ProjectConfig,
  type RuntimeCapabilityAffectedOwnership,
  type RuntimeCapabilityAffectedReleaseEffect,
} from '@farmslot/protocol';

import {
  normalizePostureRetentionMap,
  normalizeRawHostPressureAdmission,
} from './posture-and-pressure.js';
import type {
  RawRuntimeCapabilitiesConfig,
  RawRuntimeCapabilityActionRef,
  RawRuntimeCapabilityCostResource,
  RawRuntimeCapabilityProvider,
} from './project-runtime-types.js';
import { isPlainObject } from './validation-helpers.js';

function normalizeCapabilityActionRef(ref: RawRuntimeCapabilityActionRef) {
  if (ref.kind === 'resource') {
    return {
      kind: 'resource' as const,
      resourceId: ref.resource_id!,
      action: ref.action as 'boot' | 'health' | 'shutdown' | 'relaunch',
    };
  }
  if (ref.kind === 'node-tool') {
    return {
      kind: 'node-tool' as const,
      tool: 'computer-use' as const,
      profile: ref.profile!,
      action: ref.action as 'start' | 'status' | 'stop',
    };
  }
  return {
    kind: 'slot-action' as const,
    actionId: 'action_id' in ref ? ref.action_id! : '',
  };
}

function normalizeCapabilityCostResource(resource: RawRuntimeCapabilityCostResource) {
  return {
    id: resource.id!,
    access: resource.access as 'exclusive' | 'shared',
    ...(resource.capacity !== undefined ? { capacity: resource.capacity } : {}),
    ...(resource.binding === 'recording-target' ? { binding: 'recording-target' as const } : {}),
    ...(resource.kind
      ? { kind: resource.kind as 'port' | 'device' | 'process' | 'service' | 'other' }
      : {}),
    // Defaulted HERE so every catalog entry carries an explicit scope and
    // nothing downstream has to re-apply the default. An unknown value is
    // dropped to `slot` rather than passed through: the schema already
    // rejects it, and a scope nobody understands must not silently widen
    // one project's claim across the fleet.
    scope: isRuntimeCapabilityClaimScope(resource.scope) ? resource.scope : 'slot',
  };
}

function normalizeCapabilityProvider(
  provider: RawRuntimeCapabilityProvider,
): NonNullable<ProjectConfig['runtimeCapabilities']>['providers'][string] | undefined {
  if (!provider?.actions || !provider.cost || !provider.label || !provider.version) {
    return undefined;
  }
  const retention = normalizePostureRetentionMap(provider.retention);
  return {
    label: provider.label,
    ...(provider.description ? { description: provider.description } : {}),
    version: provider.version,
    dependencies: [...(provider.dependencies ?? [])],
    sharePolicy: provider.share_policy as 'exclusive' | 'shared',
    cost: {
      class: provider.cost.class as 'low' | 'medium' | 'high',
      resources: (provider.cost.resources ?? []).map(normalizeCapabilityCostResource),
    },
    ...(provider.parameters ? { parameters: provider.parameters } : {}),
    actions: {
      acquire: normalizeCapabilityActionRef(provider.actions.acquire!),
      health: normalizeCapabilityActionRef(provider.actions.health!),
      release: normalizeCapabilityActionRef(provider.actions.release!),
    },
    // Absent stays absent so the manifest resolver still derives the claim
    // from the action refs; an empty array is preserved as the explicit
    // "touches no watched resource" declaration.
    ...(Array.isArray(provider.affected_resources)
      ? {
          affectedResources: provider.affected_resources.map((claim) => ({
            resourceId: claim.resource_id!,
            ownership: (claim.ownership ?? 'capability') as RuntimeCapabilityAffectedOwnership,
            releaseEffect: (claim.release_effect ??
              'stop') as RuntimeCapabilityAffectedReleaseEffect,
          })),
        }
      : {}),
    releaseEffects: [...(provider.release_effects ?? [])],
    ...(provider.keep_warm_ms !== undefined ? { keepWarmMs: provider.keep_warm_ms } : {}),
    ...(retention ? { retention } : {}),
  };
}

export function normalizeRawRuntimeCapabilities(
  raw: RawRuntimeCapabilitiesConfig | undefined,
): ProjectConfig['runtimeCapabilities'] | undefined {
  const providersRaw = raw?.providers;
  if (!isPlainObject(providersRaw)) return undefined;
  const providers: NonNullable<ProjectConfig['runtimeCapabilities']>['providers'] = {};
  for (const [id, provider] of Object.entries(providersRaw)) {
    const normalized = normalizeCapabilityProvider(provider);
    if (normalized) providers[id] = normalized;
  }
  if (Object.keys(providers).length === 0) return undefined;
  const defaults = normalizePostureRetentionMap(raw?.posture?.defaults);
  const hostPressureAdmission = normalizeRawHostPressureAdmission(raw?.host_pressure_admission);
  return {
    providers,
    ...(defaults ? { posture: { defaults } } : {}),
    ...(hostPressureAdmission ? { hostPressureAdmission } : {}),
  };
}
