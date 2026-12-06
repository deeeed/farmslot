import { randomUUID } from 'node:crypto';

import type { QueueClaim, Run } from '@farmslot/protocol';

import {
  claimQueueItemForReplay,
  getQueueSnapshot,
  persistQueueNow,
  releaseQueueClaim,
  removeQueueItemInternal,
  renewQueueClaim,
} from '../../../backlog/dispatch-queue.js';

import { assertCancelledReplayNodeAvailable, isReplacementFor } from './slot-reclaim-policy.js';

export interface CancelledReplaySoftLock {
  claim: QueueClaim | undefined;
}

export async function releaseCancelledReplaySoftLock(lock: CancelledReplaySoftLock): Promise<void> {
  if (!lock.claim) return;
  if (releaseQueueClaim(lock.claim)) {
    await persistQueueNow();
  }
}

/**
 * Exclusive soft-lock via claim API (revoke-and-take) so replay shares the
 * same invariants as dispatch and UI gets queue.updated on claim/release.
 */
export async function acquireCancelledReplaySoftLock(
  existing: Run,
  runId: string,
): Promise<CancelledReplaySoftLock> {
  const lock: CancelledReplaySoftLock = { claim: undefined };
  if (existing.status !== 'cancelled' || !existing.workGraphId || !existing.workNodeId) {
    return lock;
  }
  // Re-check after sync prep, then durable soft-lock before any further await.
  assertCancelledReplayNodeAvailable(existing, runId);
  const replacement = getQueueSnapshot().find((item) => isReplacementFor(item, existing));
  if (!replacement) return lock;

  const holder = `replay:${runId}:${randomUUID()}`;
  // Soft-lock claim is recorded before await so a persist failure still
  // releases in-memory claim fields (failure cleanup cannot race assignment).
  const claim = claimQueueItemForReplay(replacement.id, holder, { ttlMs: 120_000 });
  if (!claim) {
    throw new Error(
      `Run ${runId.slice(0, 8)} could not be replayed: could not soft-lock ` +
        `replacement queue item ${replacement.id.slice(0, 8)}.`,
    );
  }
  lock.claim = claim;
  try {
    await persistQueueNow();
  } catch (err) {
    await releaseCancelledReplaySoftLock(lock);
    lock.claim = undefined;
    throw err;
  }
  return lock;
}

/**
 * Soft-lock was taken before long awaits. Re-validate holder+epoch and live
 * ownership before revive: expiry reclaim or concurrent replay may have stolen it.
 */
export function verifyAndRenewCancelledReplaySoftLock(
  currentBeforeReplayUpdate: Run,
  existing: Run,
  runId: string,
  lock: CancelledReplaySoftLock,
): void {
  if (
    currentBeforeReplayUpdate.status !== 'cancelled' ||
    !existing.workGraphId ||
    !existing.workNodeId
  ) {
    return;
  }
  assertCancelledReplayNodeAvailable(existing, runId);
  const held = lock.claim;
  if (!held) return;
  const locked = getQueueSnapshot().find((item) => item.id === held.itemId);
  if (!locked) {
    throw new Error(
      `Run ${runId.slice(0, 8)} could not be replayed: its replacement queue work ` +
        `was removed during prep (cancel/reclaim). The cancelled run is left cancelled.`,
    );
  }
  // Renew via claim API — fails when holder/epoch no longer match.
  if (!renewQueueClaim(held, { ttlMs: 60_000 })) {
    throw new Error(
      `Run ${runId.slice(0, 8)} could not be replayed: lost exclusive soft-lock on ` +
        `replacement queue item ${locked.id.slice(0, 8)}. The cancelled run is left cancelled.`,
    );
  }
}

export async function dropCancelledReplaySoftLockAfterRevive(
  runId: string,
  lock: CancelledReplaySoftLock,
): Promise<void> {
  const lockToDrop = lock.claim;
  if (!lockToDrop) return;
  if (getQueueSnapshot().some((item) => item.id === lockToDrop.itemId)) {
    removeQueueItemInternal(lockToDrop.itemId, `replay-revives-run:${runId}`);
    await persistQueueNow();
  }
  lock.claim = undefined; // dropped — do not re-release in catch
}
