import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
} from '@farmslot/protocol';

import { sameCapabilityParameters } from '../parameters.js';
import { sharedTargetRefusal } from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { findClaimConflict } from './claims.js';
import type { RegistryContext } from './core.js';
import { claimsOfEntry, InvalidRecordingClaimError, parameterValidator } from './lease-factory.js';
import { ACTIVE_STATES } from './lease-predicates.js';
import type { ClaimConflict, RuntimeCapabilityCatalogContext } from './types.js';

export interface ValidatedAcquireRequest {
  entry: RuntimeCapabilityCatalogEntry;
  ownedParams: RuntimeCapabilityAcquireParams;
  acquiringFamilyId: string | undefined;
  parameters: Record<string, unknown>;
  initialClaimConflict: ClaimConflict | null;
}

function validateInvocationAndFamily(
  ctx: RegistryContext,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  params: RuntimeCapabilityAcquireParams,
):
  | { ok: true; ownedParams: RuntimeCapabilityAcquireParams; acquiringFamilyId: string | undefined }
  | { ok: false; result: RuntimeCapabilityAcquireResult } {
  if (
    params.invocationId !== undefined &&
    (catalog.recordingCapability !== entry.id ||
      typeof params.invocationId !== 'string' ||
      !params.invocationId.trim() ||
      params.invocationId !== params.invocationId.trim() ||
      params.invocationId.length > 128)
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'invalid-request',
          capabilityId: entry.id,
          reason:
            'Invocation identity requires the configured recording capability and a nonempty trimmed identifier of at most 128 characters',
        },
      },
    };
  }
  if (
    params.invocationId !== undefined &&
    !ctx.options.recordingOwnerMatches?.(params.ownerRunId, params.slotId, catalog.project)
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'invalid-request',
          capabilityId: entry.id,
          reason: 'The recording no longer owns its active run, project and slot allocation',
        },
      },
    };
  }
  // The run record is the authority on family membership. `ownerFamilyId` is
  // optional on the wire, so a caller could omit it and get a family-less lease
  // that family cleanup then misses, or pass someone else's family and be
  // cleaned by the wrong one. Derive it here, reject a mismatch, and stamp the
  // derived value on everything below so the lease itself carries the truth.
  const authoritativeFamilyId = ctx.options.familyForRun?.(params.ownerRunId);
  if (
    authoritativeFamilyId !== undefined &&
    params.ownerFamilyId !== undefined &&
    params.ownerFamilyId !== authoritativeFamilyId
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'invalid-request',
          capabilityId: entry.id,
          reason: `ownerFamilyId '${params.ownerFamilyId}' does not match the family of run '${params.ownerRunId}' ('${authoritativeFamilyId}')`,
        },
      },
    };
  }
  const acquiringFamilyId = params.ownerFamilyId ?? authoritativeFamilyId;
  // Everything downstream — lease owner, events, dependency acquisitions —
  // uses the resolved family, never the caller's optional field.
  const ownedParams: RuntimeCapabilityAcquireParams =
    acquiringFamilyId === params.ownerFamilyId
      ? params
      : { ...params, ...(acquiringFamilyId ? { ownerFamilyId: acquiringFamilyId } : {}) };
  const fenced = ctx.fenceVerdict(params.ownerRunId, acquiringFamilyId);
  if (fenced) {
    // Fail closed. Handing a provider to a run that has already been torn down
    // leaks it: nothing will release it again.
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'invalid-request',
          capabilityId: entry.id,
          reason:
            fenced.scope === 'owner'
              ? `Run '${fenced.id}' has already had its terminal capability cleanup; it cannot acquire '${entry.id}'`
              : `Family '${fenced.id}' has already had its terminal capability cleanup; run '${params.ownerRunId}' cannot acquire '${entry.id}'`,
        },
      },
    };
  }
  return { ok: true, ownedParams, acquiringFamilyId };
}

function validateParametersAndClaims(
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  params: RuntimeCapabilityAcquireParams,
):
  | { ok: true; parameters: Record<string, unknown>; initialClaimConflict: ClaimConflict | null }
  | { ok: false; result: RuntimeCapabilityAcquireResult } {
  const parameters = structuredClone(params.parameters ?? params.proofRequirement.parameters ?? {});
  if (entry.parameters) {
    try {
      const validate = parameterValidator(entry.parameters);
      if (!validate(parameters)) {
        const issue = validate.errors?.[0];
        return {
          ok: false,
          result: {
            ok: false,
            conflict: {
              kind: 'invalid-request',
              capabilityId: entry.id,
              reason: `Capability parameters are invalid${
                issue ? ` at ${issue.instancePath || '/'}: ${issue.message ?? 'invalid value'}` : ''
              }`,
            },
          },
        };
      }
    } catch (error) {
      return {
        ok: false,
        result: {
          ok: false,
          conflict: {
            kind: 'invalid-request',
            capabilityId: entry.id,
            reason: `Capability parameter schema is invalid: ${
              error instanceof Error ? error.message : String(error)
            }`,
          },
        },
      };
    }
  }
  const foreign = sharedTargetRefusal(catalog.sharedDevice, entry, parameters);
  if (foreign) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: { kind: 'invalid-request', capabilityId: entry.id, reason: foreign },
      },
    };
  }
  // Validate bound identities before any target guard, proof-plan write or provider action.
  let initialClaimConflict: ClaimConflict | null;
  try {
    claimsOfEntry(entry, parameters);
    initialClaimConflict = findClaimConflict(
      snapshot,
      catalog,
      entry,
      params.slotId,
      params.ownerRunId,
      parameters,
      params.invocationId,
    );
  } catch (error) {
    if (!(error instanceof InvalidRecordingClaimError)) throw error;
    return {
      ok: false,
      result: {
        ok: false,
        conflict: { kind: 'invalid-request', capabilityId: entry.id, reason: error.message },
      },
    };
  }
  const priorBoundLease = entry.cost.resources.some((claim) => claim.binding === 'recording-target')
    ? snapshot.leases.find(
        (lease) =>
          lease.slotId === params.slotId &&
          lease.capabilityId === entry.id &&
          lease.owner.runId === params.ownerRunId &&
          lease.invocationId === params.invocationId &&
          ACTIVE_STATES.has(lease.state),
      )
    : undefined;
  if (priorBoundLease && !sameCapabilityParameters(priorBoundLease.parameters, parameters)) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'invalid-request',
          capabilityId: entry.id,
          reason: 'Existing recording lease has different frozen parameters',
        },
      },
    };
  }
  return { ok: true, parameters, initialClaimConflict };
}

export function validateAcquireRequest(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  params: RuntimeCapabilityAcquireParams,
):
  | { ok: true; validated: ValidatedAcquireRequest }
  | { ok: false; result: RuntimeCapabilityAcquireResult } {
  const entry = catalog.capabilities.find((capability) => capability.id === params.capabilityId);
  if (!entry) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'unavailable',
          capabilityId: params.capabilityId,
          reason: `Capability '${params.capabilityId}' is not in the ${catalog.project} catalog`,
        },
      },
    };
  }
  const identity = validateInvocationAndFamily(ctx, catalog, entry, params);
  if (!identity.ok) return identity;
  if (entry.availability.state !== 'available') {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'unavailable',
          capabilityId: entry.id,
          reason: entry.availability.reason ?? 'provider unavailable',
        },
      },
    };
  }
  if (params.proofRequirement.capabilityId !== params.capabilityId) {
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'invalid-request',
          capabilityId: entry.id,
          reason: 'proofRequirement.capabilityId must match capabilityId',
        },
      },
    };
  }
  const paramCheck = validateParametersAndClaims(snapshot, catalog, entry, params);
  if (!paramCheck.ok) return paramCheck;
  return {
    ok: true,
    validated: {
      entry,
      ownedParams: identity.ownedParams,
      acquiringFamilyId: identity.acquiringFamilyId,
      parameters: paramCheck.parameters,
      initialClaimConflict: paramCheck.initialClaimConflict,
    },
  };
}
