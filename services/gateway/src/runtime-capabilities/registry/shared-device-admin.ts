import { type RuntimeCapabilityHandoff, SharedDeviceRefusal } from '@farmslot/protocol';

import {
  authorizeSharedDeviceMutation,
  type PrincipalGenerationLookup,
  type SharedDeviceActor,
} from '../shared-devices/authority.js';
import { isolationPolicyDigest } from '../shared-devices/isolation.js';
import { closeReleasedSharedWindows } from '../shared-devices/registry-hooks.js';
import { beginOutgoing, latestHandoff, windowById } from '../shared-devices/windows.js';

import { drainClaimIds } from './claim-drain.js';
import type { RegistryContext } from './core.js';

export interface RetryCleanParams {
  slotId: string;
  physicalId: string;
  actor: SharedDeviceActor;
  currentGeneration: PrincipalGenerationLookup;
  /** The quarantine the caller saw; a newer one is refused instead of cleaned. */
  expected?: { handoffId: string; epoch: number };
}

export function assertExpectedHandoff(
  handoff: RuntimeCapabilityHandoff | undefined,
  expected: RetryCleanParams['expected'],
): void {
  if (!expected) return;
  if (handoff?.id !== expected.handoffId || handoff.epoch !== expected.epoch)
    throw new SharedDeviceRefusal('stale-epoch', 'The device was handed over since it was shown');
}

/**
 * ADR-080 B5.3 `retry-clean`: the holder principal or an admin re-runs the
 * FULL outgoing floor on a quarantined device under a fresh epoch. Only a clean
 * receipt lifts the quarantine; the FIFO drain follows in the same mutation.
 * A failure leaves it quarantined, never retried into a pass silently.
 */
export async function retryCleanSharedDevice(
  ctx: RegistryContext,
  params: RetryCleanParams,
): Promise<'clean' | 'quarantined'> {
  const binding = (await ctx.options.catalogForSlot(params.slotId)).sharedDevice;
  if (binding?.device.physicalId !== params.physicalId) {
    throw new SharedDeviceRefusal(
      'shared-target-unresolved',
      `${params.slotId} does not borrow ${params.physicalId}`,
    );
  }
  const locked = () => ctx.deviceLocks.of(params.physicalId);
  return ctx.mutateWhenFree(locked, async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const handoff = latestHandoff(snapshot, params.physicalId);
    assertExpectedHandoff(handoff, params.expected);
    if (handoff?.state !== 'quarantined') return 'clean';
    const window = windowById(snapshot, handoff.toWindowId ?? handoff.fromWindowId ?? '');
    if (!window || window.slotId !== params.slotId) {
      throw new SharedDeviceRefusal(
        'authority-refused',
        `${params.physicalId} was quarantined by another slot's window`,
      );
    }
    authorizeSharedDeviceMutation(window, params.actor, params.currentGeneration);
    // Cleanup after revocation runs under registry authority, never the former
    // borrower: the window is fenced to `closing` and only the policy runs.
    beginOutgoing(
      snapshot,
      window,
      { id: binding.policy.id, digest: isolationPolicyDigest(binding.policy) },
      ctx.timestamp(),
    );
    window.leaseIds = [];
    await closeReleasedSharedWindows(ctx, snapshot, binding);
    const state = latestHandoff(snapshot, params.physicalId)?.state;
    if (state === 'clean') drainClaimIds(ctx, snapshot, [params.physicalId]);
    await ctx.persist(snapshot);
    return state === 'clean' ? 'clean' : 'quarantined';
  });
}

/**
 * ADR-080 drain trigger for a config reload: nothing was freed, yet a fixed
 * policy or pool entry can make a head waiter admissible. Every queued claim
 * is re-checked; a claim that is still held grants nothing.
 */
export async function drainQueuedClaims(ctx: RegistryContext): Promise<void> {
  await ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const claimIds = new Set<string>();
    for (const lease of snapshot.leases) {
      if (lease.state === 'queued' && lease.wait?.kind === 'scoped-claim') {
        claimIds.add(lease.wait.claimId);
      }
    }
    if (claimIds.size === 0) return;
    drainClaimIds(ctx, snapshot, [...claimIds].sort());
    await ctx.persist(snapshot);
  });
}
