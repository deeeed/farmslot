import type {
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
} from '@farmslot/protocol';

import { sameCapabilityParameters, stableJson } from '../parameters.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { RegistryContext } from './core.js';
import { recordCleanupFailure } from './lease-predicates.js';
import { rollbackLeases } from './rollback.js';
import type { RuntimeCapabilityActionResult, RuntimeCapabilityCatalogContext } from './types.js';

async function cleanupUnhealthyOrChangedWarmLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  warmLease: RuntimeCapabilityLease,
  warmProvenanceChanged: boolean,
  rollbackNew: () => Promise<void>,
): Promise<RuntimeCapabilityAcquireResult | null> {
  const staleEntry = warmProvenanceChanged
    ? catalog.capabilities.find(
        (capability) => capability.provenance.digest === warmLease.provenance.digest,
      )
    : undefined;
  if (warmProvenanceChanged && !staleEntry) {
    // Fail closed. The definition that started this provider is gone from
    // the catalog, so the only release action on hand belongs to a
    // different definition. If its target changed, running it stops the
    // wrong thing, leaves the old provider up, and a second one starts
    // beside it — while the acquire reports success. Refuse instead, and
    // say what the operator has to do.
    warmLease.state = 'error';
    warmLease.cleanupFailure =
      `Warm provider was started by a provider definition (digest ${warmLease.provenance.digest}) ` +
      `that is no longer in the ${catalog.project} catalog, so its own release action is unavailable ` +
      'and cleanup was refused rather than guessed from the current definition. Stop the provider, ' +
      'then retry.';
    warmLease.keepWarmUntil = undefined;
    warmLease.updatedAt = ctx.timestamp();
    ctx.recordEvent(snapshot, {
      kind: 'recovery-rejected',
      slotId: warmLease.slotId,
      capabilityId: warmLease.capabilityId,
      leaseId: warmLease.id,
      owner: warmLease.owner,
      detail: warmLease.cleanupFailure,
    });
    await rollbackNew();
    return {
      ok: false,
      conflict: {
        kind: 'unavailable',
        capabilityId: entry.id,
        reason: `${warmLease.cleanupFailure} (lease ${warmLease.id})`,
      },
    };
  }
  const cleanup = await ctx.releaseProvider(warmLease, staleEntry ?? entry);
  warmLease.keepWarmUntil = undefined;
  if (!cleanup.ok) {
    warmLease.state = 'error';
    const failure = recordCleanupFailure(warmLease, cleanup, 'warm-provider cleanup failed');
    warmLease.updatedAt = ctx.timestamp();
    await rollbackNew();
    return {
      ok: false,
      conflict: { kind: 'unavailable', capabilityId: entry.id, reason: failure },
    };
  }
  return null;
}

/**
 * Inspect any warm lease on the slot before starting a new provider: adopt it
 * when provenance, parameters, and health match, or clean it up / fail closed
 * so a second instance is never booted beside a running warm process.
 */
export async function resolveWarmProviderAdoption(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  slotId: string,
  parameters: Record<string, unknown>,
  active: readonly RuntimeCapabilityLease[],
  existingLeaseIds: ReadonlySet<string>,
): Promise<
  | { ok: true; warmLease: RuntimeCapabilityLease | undefined; warmProviderHealthy: boolean }
  | { ok: false; result: RuntimeCapabilityAcquireResult }
> {
  // Any lease still carrying a keep-warm deadline, expired or not. An elapsed
  // deadline is a schedule, not proof the provider stopped: the sweeper may
  // not have run yet. Ignoring those started a second instance blind, so the
  // health check below decides — adopt it, or clean it up and acquire fresh.
  const warmLease = snapshot.leases.find(
    (candidate) =>
      candidate.slotId === slotId &&
      candidate.capabilityId === entry.id &&
      candidate.state === 'released' &&
      (candidate.keepWarmUntil !== undefined || candidate.providerCleanupDeferred !== undefined),
  );
  if (active.length > 0 || !warmLease) {
    return { ok: true, warmLease, warmProviderHealthy: false };
  }
  // A warm lease from an older provider definition still describes a running
  // process. Filtering it out by digest left it running and started a second
  // one beside it. It is never adopted — the old definition's behaviour is not
  // the new one's — but it is cleaned up first, through its own lease record.
  const warmProvenanceChanged = warmLease.provenance.digest !== entry.provenance.digest;
  // A warm provider acquired for a DIFFERENT device is not this acquisition's
  // provider. It is never adopted, and it is never simply ignored either: its
  // process is still running, so it is cleaned up through its own lease — with
  // its own parameters — before the requested device is booted beside it.
  const warmParametersDiffer = !sameCapabilityParameters(warmLease.parameters, parameters);
  const warmHealth: RuntimeCapabilityActionResult = warmProvenanceChanged
    ? { ok: false, detail: 'warm provider predates the current provider definition' }
    : warmParametersDiffer
      ? {
          ok: false,
          detail: `warm provider was acquired for a different device target (${stableJson(
            warmLease.parameters,
          )})`,
        }
      : // Probed with the WARM lease's own parameters: the question is
        // whether THAT provider is still up, not whether the requested one is.
        await ctx.runAction(slotId, entry.actions.health, warmLease.parameters, entry);

  const rollbackNew = async () =>
    rollbackLeases(
      ctx,
      snapshot,
      catalog,
      snapshot.leases.filter((lease) => !existingLeaseIds.has(lease.id)).map((lease) => lease.id),
    );

  if (warmHealth.unavailable) {
    await rollbackNew();
    warmLease.health = { state: 'unknown', checkedAt: ctx.timestamp(), detail: warmHealth.detail };
    return {
      ok: false,
      result: {
        ok: false,
        conflict: {
          kind: 'unavailable',
          capabilityId: entry.id,
          reason: warmHealth.detail ?? 'Warm provider observation unavailable',
        },
      },
    };
  }
  if (warmHealth.ok) {
    warmLease.keepWarmUntil = undefined;
    return { ok: true, warmLease, warmProviderHealthy: true };
  }
  const failure = await cleanupUnhealthyOrChangedWarmLease(
    ctx,
    snapshot,
    catalog,
    entry,
    warmLease,
    warmProvenanceChanged,
    rollbackNew,
  );
  if (failure) return { ok: false, result: failure };
  return { ok: true, warmLease, warmProviderHealthy: false };
}
