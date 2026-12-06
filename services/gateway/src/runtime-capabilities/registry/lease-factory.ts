import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js';

import {
  type RecipeRecordingTarget,
  recordingTargetClaimKey,
  type RuntimeCapabilityAcquireParams,
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityClaimScope,
  runtimeCapabilityClaimScope,
  type RuntimeCapabilityLease,
  type RuntimeCapabilityLeaseClaim,
  validateRecipeRecordingTarget,
} from '@farmslot/protocol';

import { stableJson } from '../parameters.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { RuntimeCapabilityCatalogContext } from './types.js';

const parameterAjv = new Ajv2020({ allErrors: true, strict: false });
const parameterValidators = new Map<string, ValidateFunction>();

export class InvalidRecordingClaimError extends Error {}

export function parameterValidator(schema: Record<string, unknown>): ValidateFunction {
  const key = stableJson(schema);
  const cached = parameterValidators.get(key);
  if (cached) return cached;
  const validator = parameterAjv.compile(schema);
  parameterValidators.set(key, validator);
  return validator;
}

/** Parameter names a provider's own schema declares, or none when it has no schema. */
export function declaredParameterNames(
  entry: Pick<RuntimeCapabilityCatalogEntry, 'parameters'>,
): readonly string[] {
  const properties = (entry.parameters as { properties?: Record<string, unknown> } | undefined)
    ?.properties;
  return properties && typeof properties === 'object' ? Object.keys(properties) : [];
}

function resolveRecordingBindingClaim(
  entry: Pick<RuntimeCapabilityCatalogEntry, 'parameters'>,
  claim: RuntimeCapabilityCatalogEntry['cost']['resources'][number],
  scope: RuntimeCapabilityClaimScope,
  parameters: Record<string, unknown>,
): RuntimeCapabilityLeaseClaim {
  if (!entry.parameters)
    throw new InvalidRecordingClaimError('Recording binding requires a declared parameter schema');
  let validate: ValidateFunction;
  try {
    validate = parameterValidator(entry.parameters);
  } catch (error) {
    // Invalid provider schemas refuse admission before a queue place or provider exists.
    throw new InvalidRecordingClaimError(
      `Recording parameter schema is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!validate(parameters))
    throw new InvalidRecordingClaimError('Recording parameters do not match the declared provider');
  const recording = parameters.recording;
  if (!recording || typeof recording !== 'object' || Array.isArray(recording))
    throw new InvalidRecordingClaimError(
      'Recording binding requires backend and target parameters',
    );
  const payload = recording as Record<string, unknown>;
  if (
    Object.keys(payload).some((field) => field !== 'backend' && field !== 'target') ||
    typeof payload.backend !== 'string' ||
    !payload.backend.trim()
  )
    throw new InvalidRecordingClaimError('Recording identity accepts only backend and target');
  const targetValidation = validateRecipeRecordingTarget(payload.target);
  if (targetValidation.status !== 'valid')
    throw new InvalidRecordingClaimError(
      'Recording target does not match the canonical target contract',
    );
  const target = payload.target as RecipeRecordingTarget;
  const expectedScope = target.kind === 'android-device' ? 'fleet' : 'machine';
  if (claim.access !== 'exclusive' || scope !== expectedScope)
    throw new InvalidRecordingClaimError(
      'Recording claim requires exclusive access at its target scope',
    );
  return {
    id: `${claim.id}/${recordingTargetClaimKey({ backend: payload.backend, target })}`,
    access: claim.access,
    scope,
  };
}

/** Resolve declared claims from the validated, frozen acquisition parameters. */
export function claimsOfEntry(
  entry: Pick<RuntimeCapabilityCatalogEntry, 'cost' | 'parameters'>,
  parameters: Record<string, unknown>,
): RuntimeCapabilityLeaseClaim[] {
  return entry.cost.resources.map((claim) => {
    const scope = runtimeCapabilityClaimScope(claim);
    if (claim.binding !== 'recording-target')
      return {
        id: claim.id,
        access: claim.access,
        scope,
        ...(claim.capacity !== undefined ? { capacity: claim.capacity } : {}),
      };
    return resolveRecordingBindingClaim(entry, claim, scope, parameters);
  });
}

/**
 * What to acquire a dependency with. The caller's explicit map wins; the
 * stored proof plan is the fallback for callers that do not reconcile a whole
 * plan at once. Never `{}` when the plan says otherwise — that silently pins
 * the slot's configured device under a re-target.
 */
export function parametersForDependency(
  snapshot: RuntimeCapabilityStoreSnapshot,
  params: RuntimeCapabilityAcquireParams,
  dependencyId: string,
): Record<string, unknown> {
  const explicit = params.dependencyParameters?.[dependencyId];
  if (explicit) return structuredClone(explicit);
  const planned = snapshot.proofPlans[params.ownerRunId]?.requirements.find(
    (requirement) => requirement.capabilityId === dependencyId,
  )?.parameters;
  return planned ? structuredClone(planned) : {};
}

export function createLease(
  leaseId: string,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  /** Callers pass the family-resolved params, never the raw request. */
  params: RuntimeCapabilityAcquireParams,
  parameters: Record<string, unknown>,
  dependencyLeaseIds: string[],
  now: string,
  state: RuntimeCapabilityLease['state'],
): RuntimeCapabilityLease {
  return {
    id: leaseId,
    slotId: params.slotId,
    project: catalog.project,
    capabilityId: entry.id,
    ...(catalog.recordingCapability === entry.id && params.invocationId !== undefined
      ? {
          purpose: 'recording' as const,
          invocationId: params.invocationId,
          proofRequirement: structuredClone(params.proofRequirement),
        }
      : {}),
    owner: {
      runId: params.ownerRunId,
      ...(params.ownerFamilyId ? { familyId: params.ownerFamilyId } : {}),
    },
    state,
    referenceCount: 1,
    parameters: structuredClone(parameters),
    provenance: structuredClone(entry.provenance),
    health: { state: 'unknown' },
    dependencyLeaseIds,
    updatedAt: now,
    // Resolved from the catalog HERE, once, and persisted. Judging this
    // lease's claims from another slot later would otherwise need that
    // slot's catalog — possibly from another project, possibly mid-write.
    ...(catalog.machine ? { machine: catalog.machine } : {}),
    claims: claimsOfEntry(entry, parameters),
  };
}
