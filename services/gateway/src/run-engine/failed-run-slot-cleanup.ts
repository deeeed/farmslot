// The reset a failed or blocked run applies to its slot, without the run's own release.
import {
  readSlotRow,
  resetSlotIf,
  SLOT_PHASE_RELEASING,
  slotReleasingFenceFields,
} from '../core/state.js';
import { failedRunSlotCleanup } from '../dispatch/slot-scoring.js';
import { runUsesEvalTrialCapsule } from '../evals/trial-policy.js';
import { releaseSlotDeviceClaims } from '../fleet/slot-device-claims.js';
import { getRun } from '../runs/store.js';

import { releaseCompletedRunSlot, teardownWorkerOnSlot } from './method-ports.js';

/**
 * A terminal run may reset only a slot it OWNS — and even then a pending
 * foreign handoff reservation survives (the incoming nudge's delivery is
 * mid-flight; see failedRunSlotCleanup). A run that merely held a
 * reservation clears just that reservation — the prior owner's worker is
 * still running and must not be marked ready — and a run named nowhere on
 * the slot touches nothing.
 *
 * Classification and the matching write happen in ONE serialized transition:
 * a per-plan CAS cascade let a rival write shift the plan between attempts
 * and strand the slot. The full-reset branch first fences the slot as
 * `releasing` (every claim path refuses it), runs the caller's destructive
 * process/agent teardown behind that fence — never on an unfenced slot a
 * rival could claim or reserve mid-kill — then applies the final reset
 * guarded on the fence epoch, mirroring slotRelease. A slot already
 * mid-release is left to the release that owns the teardown.
 */
export async function cleanupSlotAfterRunFailure(
  slotId: string,
  runId: string,
  reason: string,
  destructiveCleanup?: () => Promise<void>,
  // Injected only so the escalated branch is reachable from a test without
  // mocking a module; production always takes the lazy import below.
  teardownWorker?: (slotId: string) => Promise<void>,
  options: { preserveRetainedWorker?: boolean } = {},
): Promise<void> {
  const failed = getRun(runId);
  if (failed?.status === 'failed') {
    const { ownsRunSlotCleanup, readSlotRow } = await import('../core/index.js');
    if (ownsRunSlotCleanup(await readSlotRow(slotId), runId)) {
      // Resetting the row alone loses the cleanup authority while detached
      // workers, dev servers and devices remain alive on the slot.
      await releaseCompletedRunSlot(failed);
      return;
    }
  }
  const { slotOwnershipReleaseFields, transitionSlotStatus } = await import('../core/index.js');
  // Object holder rather than a `let`: assignments inside the decide closure
  // are invisible to control-flow narrowing on a plain local.
  const planRef: {
    value: ReturnType<typeof failedRunSlotCleanup> | 'already-releasing';
    escalated: boolean;
  } = { value: 'none', escalated: false };
  const transition = await transitionSlotStatus(slotId, (slot) => {
    if (slot.phase === SLOT_PHASE_RELEASING) {
      planRef.value = 'already-releasing';
      return null;
    }
    const plan = failedRunSlotCleanup(slot, runId, getRun, options);
    planRef.value = plan;
    // Escalated: this run merely held the reservation and the recorded owner
    // is dead — the reset also owns physical worker teardown (below).
    planRef.escalated = plan === 'reset' && slot.current_run_id !== runId;
    switch (plan) {
      case 'reset':
        return { fields: slotReleasingFenceFields() };
      case 'release-keep-handoff':
        return { fields: slotOwnershipReleaseFields(), endsOwnership: true };
      case 'clear-reservation':
        return { fields: { handoff_run_id: null } };
      default:
        return null;
    }
  });
  if (planRef.value === 'reset' && transition.applied) {
    if (planRef.escalated) {
      // The dead owner's worker may still be writing in the worktree (fresh
      // reuse escalates here precisely when its kill threw mid-teardown), so
      // it must be dead before the slot is published ready — otherwise the
      // next PREPARE races a live worker in the same checkout. A failed kill
      // leaves the releasing fence up: non-dispatchable and visible to the
      // operator, instead of a dispatchable row hiding a live worker.
      try {
        const kill = teardownWorker ?? teardownWorkerOnSlot;
        await kill(slotId);
      } catch (err) {
        // The fence deliberately stays up and the slot is NOT published ready —
        // a dispatchable row hiding a live worker is the worse outcome. What
        // changed is that this is no longer only logged: returning quietly
        // reported a clean teardown for a slot left fenced with a worker that
        // may still be writing, so the transition recorded success for it.
        const detail = (err as Error).message.slice(0, 200);
        console.warn(
          `[run-engine] worker kill failed for ${slotId} after ${reason}; leaving the releasing fence up: ${detail}`,
        );
        throw new Error(
          `worker kill failed for ${slotId} after ${reason}; slot left fenced as releasing: ${detail}`,
          { cause: err },
        );
      }
    }
    let destructiveFailure: Error | undefined;
    if (destructiveCleanup) {
      try {
        await destructiveCleanup();
      } catch (err) {
        // The fence must not strand the slot in `releasing`, so the reset below
        // still runs. What changed is that the failure is no longer only
        // logged: it is rethrown after the reset, so the terminal transition
        // records an advisory failure instead of reporting a clean teardown for
        // a slot whose processes may still be alive.
        destructiveFailure = err as Error;
      }
    }
    const fenced = (slot: Readonly<Record<string, unknown>>) =>
      (Number(slot.slot_epoch) || 0) === (transition.epoch ?? -1);
    // Like a failed kill, a failed blind trial Git restore leaves the fence up.
    await restoreTrialGitBeforeReset(slotId, runId, reason, fenced, destructiveFailure);
    await releaseSlotDeviceClaims(slotId, runId, { owns: fenced });
    await resetSlotIf(slotId, fenced);
    if (destructiveFailure) {
      console.warn(
        `[run-engine] destructive cleanup for ${slotId} after ${reason}: ${destructiveFailure.message.slice(0, 200)}`,
      );
      throw new Error(
        `destructive cleanup for ${slotId} after ${reason} failed: ${destructiveFailure.message.slice(0, 200)}`,
      );
    }
    console.log(`[run-engine] slot ${slotId} reset to ready/idle after ${reason}`);
    return;
  }
  if (planRef.value === 'release-keep-handoff' && transition.applied) {
    console.log(
      `[run-engine] slot ${slotId} ownership released after ${reason}; pending handoff reservation preserved`,
    );
    return;
  }
  if (planRef.value === 'clear-reservation' && transition.applied) {
    console.log(`[run-engine] cleared handoff reservation on ${slotId} after ${reason}`);
    return;
  }
  console.log(
    `[run-engine] slot ${slotId} cleanup after ${reason}: ${planRef.value === 'already-releasing' ? 'in-flight release owns the teardown' : 'not owned by terminal run'}; left untouched`,
  );
}

/**
 * A blind trial's isolated Git (no origin, fetches refused) is never published ready. Restores
 * it when the failing run or the slot's owner used a trial capsule, under the reset fence.
 */
async function restoreTrialGitBeforeReset(
  slotId: string,
  runId: string,
  reason: string,
  fenced: (slot: Readonly<Record<string, unknown>>) => boolean,
  destructiveFailure: Error | undefined,
): Promise<void> {
  const owner = (await readSlotRow(slotId))?.current_run_id;
  const released = [runId, owner];
  const capsule = released.some((id) => {
    const run = typeof id === 'string' ? getRun(id) : undefined;
    return !!run && runUsesEvalTrialCapsule(run);
  });
  if (!capsule) return;
  const { restoreLeftoverBlindTrialGitBeforeReset } =
    await import('../evals/blind-trial-leftover.js');
  // A blocked worker has not ended, but this reset takes its slot back: its trial is released.
  if (!(await restoreLeftoverBlindTrialGitBeforeReset(slotId, fenced, released)))
    throw new Error(
      `blind trial Git restore failed for ${slotId} after ${reason}; slot left fenced as releasing` +
        (destructiveFailure
          ? `; destructive cleanup also failed: ${destructiveFailure.message.slice(0, 200)}`
          : ''),
      destructiveFailure && { cause: destructiveFailure },
    );
}
