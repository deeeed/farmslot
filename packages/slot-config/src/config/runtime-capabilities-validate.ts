import {
  validateHostPressureAdmission,
  validatePostureRetentionMap,
} from './posture-and-pressure.js';
import type { RawRuntimeCapabilityProvider } from './project-runtime-types.js';
import type { RawProjectJson } from './project-types.js';
import {
  validateCapabilityActionRef,
  validateCapabilityAffectedResources,
  validateCapabilityCostResource,
  validateNodeToolProvider,
} from './runtime-capabilities-actions.js';
import { isPlainObject } from './validation-helpers.js';

const CAPABILITY_ID_RE = /^[a-z][a-z0-9.-]*$/;

function validateCapabilityDependencies(
  id: string,
  dependencies: unknown,
  providers: Record<string, RawRuntimeCapabilityProvider>,
  field: string,
  projectConfig: string,
): void {
  if (dependencies === undefined) return;
  if (!Array.isArray(dependencies) || dependencies.some((dep) => typeof dep !== 'string')) {
    throw new Error(`${projectConfig}: ${field}.dependencies must be a string array`);
  }
  for (const dependency of dependencies) {
    if (!(dependency in providers) || dependency === id) {
      throw new Error(
        `${projectConfig}: ${field}.dependencies contains invalid id "${dependency}"`,
      );
    }
  }
  if (new Set(dependencies).size !== dependencies.length) {
    throw new Error(`${projectConfig}: ${field}.dependencies contains duplicates`);
  }
}

function validateCapabilityProviderHeader(
  id: string,
  provider: RawRuntimeCapabilityProvider,
  field: string,
  projectConfig: string,
): void {
  if (!CAPABILITY_ID_RE.test(id)) {
    throw new Error(`${projectConfig}: runtime capability id "${id}" is invalid`);
  }
  if (!isPlainObject(provider)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  if (typeof provider.label !== 'string' || !provider.label.trim()) {
    throw new Error(`${projectConfig}: ${field}.label must be a non-empty string`);
  }
  if (typeof provider.version !== 'string' || !provider.version.trim()) {
    throw new Error(`${projectConfig}: ${field}.version must be a non-empty string`);
  }
  if (!['exclusive', 'shared'].includes(String(provider.share_policy))) {
    throw new Error(`${projectConfig}: ${field}.share_policy must be exclusive or shared`);
  }
}

function validateCapabilityProvider(
  id: string,
  provider: RawRuntimeCapabilityProvider,
  providers: Record<string, RawRuntimeCapabilityProvider>,
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const field = `runtime_capabilities.providers.${id}`;
  validateCapabilityProviderHeader(id, provider, field, projectConfig);
  if (!provider.cost || !['low', 'medium', 'high'].includes(String(provider.cost.class))) {
    throw new Error(`${projectConfig}: ${field}.cost.class must be low, medium, or high`);
  }
  if (!Array.isArray(provider.cost.resources)) {
    throw new Error(`${projectConfig}: ${field}.cost.resources must be an array`);
  }
  for (const [index, resource] of provider.cost.resources.entries()) {
    validateCapabilityCostResource(resource, index, provider, field, projectConfig);
  }
  validateCapabilityDependencies(id, provider.dependencies, providers, field, projectConfig);
  if (!isPlainObject(provider.actions)) {
    throw new Error(`${projectConfig}: ${field}.actions must be an object`);
  }
  validateCapabilityActionRef(
    provider.actions.acquire,
    `${field}.actions.acquire`,
    projectJson,
    projectConfig,
  );
  validateCapabilityActionRef(
    provider.actions.health,
    `${field}.actions.health`,
    projectJson,
    projectConfig,
  );
  validateCapabilityActionRef(
    provider.actions.release,
    `${field}.actions.release`,
    projectJson,
    projectConfig,
  );
  validateNodeToolProvider(provider, field, projectConfig);
  validateCapabilityAffectedResources(
    provider.affected_resources,
    field,
    projectJson,
    projectConfig,
  );
  if (
    !Array.isArray(provider.release_effects) ||
    provider.release_effects.some((effect) => typeof effect !== 'string' || !effect.trim())
  ) {
    throw new Error(`${projectConfig}: ${field}.release_effects must contain strings`);
  }
  if (
    provider.keep_warm_ms !== undefined &&
    (!Number.isInteger(provider.keep_warm_ms) || provider.keep_warm_ms < 0)
  ) {
    throw new Error(`${projectConfig}: ${field}.keep_warm_ms must be a non-negative integer`);
  }
  validatePostureRetentionMap(
    provider.retention,
    `${field}.retention`,
    projectConfig,
    provider.retention !== undefined,
  );
  if (provider.parameters !== undefined && !isPlainObject(provider.parameters)) {
    throw new Error(`${projectConfig}: ${field}.parameters must be a JSON Schema object`);
  }
}

function assertAcyclicCapabilityDependencies(
  ids: readonly string[],
  providers: Record<string, RawRuntimeCapabilityProvider>,
  projectConfig: string,
): void {
  for (const id of ids) {
    const visiting = new Set<string>();
    const visit = (candidate: string): void => {
      if (visiting.has(candidate)) {
        throw new Error(
          `${projectConfig}: runtime capability dependency cycle contains "${candidate}"`,
        );
      }
      visiting.add(candidate);
      for (const dependency of providers[candidate]?.dependencies ?? []) visit(dependency);
      visiting.delete(candidate);
    };
    visit(id);
  }
}

export function validateRuntimeCapabilitiesConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.runtime_capabilities;
  const recordingCapability = projectJson.recipe?.recordingCapability;
  if (!cfg) {
    if (recordingCapability) {
      throw new Error(
        `${projectConfig}: recipe.recordingCapability requires a declared runtime capability`,
      );
    }
    return;
  }
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: runtime_capabilities must be an object`);
  }
  const providers = cfg.providers;
  if (!isPlainObject(providers)) {
    throw new Error(`${projectConfig}: runtime_capabilities.providers must be an object`);
  }
  if (
    recordingCapability &&
    !Object.prototype.hasOwnProperty.call(providers, recordingCapability)
  ) {
    throw new Error(
      `${projectConfig}: recipe.recordingCapability '${recordingCapability}' is not declared`,
    );
  }
  validatePostureRetentionMap(
    cfg.posture?.defaults,
    'runtime_capabilities.posture.defaults',
    projectConfig,
    cfg.posture !== undefined,
  );
  validateHostPressureAdmission(cfg.host_pressure_admission, projectConfig);
  const ids = Object.keys(providers);
  if (ids.length === 0) {
    throw new Error(`${projectConfig}: runtime_capabilities.providers must not be empty`);
  }
  for (const [id, provider] of Object.entries(providers)) {
    validateCapabilityProvider(id, provider, providers, projectJson, projectConfig);
  }
  assertAcyclicCapabilityDependencies(ids, providers, projectConfig);
}
