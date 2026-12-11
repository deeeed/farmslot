import type { ResourceShutdownOutcome } from '../fleet/slot-cleanup.js';

// A hook still running past this holds its slot, not every slot's runtime controls (F330).
export const SHUTDOWN_HOOK_SETTLE_GRACE_MS = 30_000;

/**
 * Run each controllable slot resource's shutdown hook for `ownerRunId` while `stillOwned` holds.
 * `unconfirmed` collects the stops a hook ran without confirming. Returns the per-resource
 * failures, or `lost` when ownership changed before a hook ran.
 */
export async function stopSlotResources(
  slotId: string,
  ownerRunId: string,
  stillOwned: () => Promise<boolean>,
  unconfirmed: string[],
  settleGraceMs: number,
): Promise<{ lost: string } | { failures: string[] }> {
  const { resolveSlotResources } = await import('../fleet/resource-manager.js');
  const { shutdownSlotResource } = await import('../fleet/slot-cleanup.js');
  const resources = await resolveSlotResources(slotId);
  const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
  const registry = getRuntimeCapabilityRegistry();
  const failures: string[] = [];
  for (const resource of [...resources].reverse()) {
    if (!resource.definition.controllable || !resource.definition.hooks?.shutdown) continue;
    if (!(await stillOwned())) return { lost: 'Slot ownership changed before runtime shutdown' };
    // A detached service may be unobserved after reconnect. Its declared shutdown
    // hook, rather than a cached running status, owns stopping it and its helpers.
    const guarded = await registry.withSlotResourceShutdown(
      slotId,
      ownerRunId,
      resource.id,
      resource.definition.type === 'device',
      async (retainDevice) => {
        if (!(await stillOwned()))
          throw new Error('Slot ownership changed before runtime shutdown');
        const pending: Promise<ResourceShutdownOutcome>[] = [];
        const result = await shutdownSlotResource(
          slotId,
          resource.id,
          true,
          !!resource.definition.hooks?.health,
          pending,
        );
        // Wait a bounded time for a timed-out hook; past that the slot queue moves on,
        // but the device stays fenced until the hook actually settles.
        const hooks = Promise.allSettled(pending);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([
          hooks.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), settleGraceMs);
          }),
        ]);
        clearTimeout(timer);
        if (settled) {
          for (const late of await hooks) {
            if (late.status === 'fulfilled' && late.value.resourceId === resource.id)
              return late.value;
          }
          return result;
        }
        retainDevice(hooks);
        return { ...result, torn: false, reason: 'shutdown hook still running after its timeout' };
      },
    );
    if (!guarded.ok) failures.push(`${resource.id}: ${guarded.reason}`);
    else if (!guarded.value.torn) {
      failures.push(`${resource.id}: ${guarded.value.reason ?? 'shutdown not confirmed'}`);
      unconfirmed.push(resource.id);
    }
  }
  return { failures };
}
