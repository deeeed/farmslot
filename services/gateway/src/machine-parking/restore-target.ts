import {
  MachineParkEligibilityCodes,
  type MachineParkRecord,
  type MachineParkReloadTier,
  type MachinePauseNativeRecoveryHandle,
  type MachinePauseRecoveryHandle,
  type Run,
} from '@farmslot/protocol';

import { rehomeParkHandleSession } from '../runners/session-lifecycle.js';

import { inspectRestoreWorkspace, slotAcceptsRestore } from './restore-slot-checks.js';
import { messageOf } from './state-helpers.js';
import type { Fleet, ParkingContext, RestoreSlotTarget, RunnerParkHostPlan } from './types.js';

/**
 * The slot this restore will re-bind, resolved the same way at every point
 * that asks: the preview, the in-transition preflight, and the restore
 * itself. One resolver rather than three readings of the same question, so a
 * client can never be shown a target the execution then disagrees with.
 *
 * The original slot wins whenever it can still take the run. Only when it
 * cannot is a re-home considered, so an idle original is never abandoned for
 * a better-scoring neighbour.
 */
export async function resolveRestoreSlotTarget(
  ctx: ParkingContext,
  run: Run,
  record: MachineParkRecord,
  fleet: Fleet,
): Promise<{ ok: true; target: RestoreSlotTarget } | { ok: false; code: string; reason: string }> {
  const availability = await slotAcceptsRestore(ctx, record.slotId, run.id);
  if (availability.ok) {
    return { ok: true, target: { kind: 'original', slotId: record.slotId } };
  }
  // Only a slot another run HOLDS is worth leaving. A preparing or
  // mid-release row is still this run's, and re-homing off it would give up a
  // slot that is about to come back while telling the operator a successor
  // took it.
  if (availability.kind !== 'taken') {
    return {
      ok: false,
      code: MachineParkEligibilityCodes.restoreSlotTaken,
      reason: availability.reason,
    };
  }
  const rehome = await resolveRehomeTarget(ctx, run, record, fleet, availability.reason);
  if (!rehome.ok) return rehome;
  // A re-home carries its handle AND the proofs the resolver just ran, as one
  // shape: repeating them in the preview costs a second round of git and tmux
  // reads per candidate AND asks the same question twice, which can answer
  // differently and leave a preview refusing a target its own resolver
  // approved. The union is what makes "a handle without its host plan"
  // unrepresentable rather than merely unlikely.
  return {
    ok: true,
    target: {
      kind: 'rehome',
      slotId: rehome.slotId,
      reason: availability.reason,
      handle: rehome.handle,
      host: rehome.host,
      reloadTier: rehome.reloadTier,
    },
  };
}

/**
 * Which slot may take this run back when a successor holds the one its park
 * freed.
 *
 * Selection is DISPATCH'S, not parking's: `findBestSlot` scores the machine's
 * free slots exactly as it would for a new run, with the preserved branch as
 * the target branch so a slot already on it wins on warm affinity and a
 * linked worktree that has the branch checked out elsewhere is refused. A
 * second scoring rule here would drift from the one dispatch actually applies.
 *
 * Every proof below is READ-ONLY and runs before anything mutates, so a
 * refusal leaves the record exactly as parked as it was:
 *
 *   1. the candidate row can be claimed at all;
 *   2. the preserved branch ref is reachable from the candidate's repo AND its
 *      tree is clean — the same inspection a same-slot restore does, which is
 *      what distinguishes a sibling worktree sharing the park's object store
 *      from an independent clone that has never seen the branch;
 *   3. the candidate declares every resource the park's manifest names, or the
 *      restore would settle `restored` having booted less than it released;
 *   4. the persisted runner session can be hosted there.
 *
 * Fails closed on runner capability before any of that: a runner whose
 * session is scoped to the workspace it was recorded in cannot be resumed
 * from another slot, and reloading it anyway would start a FRESH conversation
 * while reporting a successful restore.
 */
async function resolveRehomeTarget(
  ctx: ParkingContext,
  run: Run,
  record: MachineParkRecord,
  fleet: Fleet,
  takenReason: string,
): Promise<
  | {
      ok: true;
      slotId: string;
      handle: MachinePauseRecoveryHandle;
      host: RunnerParkHostPlan;
      reloadTier: MachineParkReloadTier;
    }
  | { ok: false; code: string; reason: string }
> {
  const taken = (code: string, reason: string) => ({ ok: false as const, code, reason });
  const workspace = record.preservedWorkspace;
  // Nothing to re-home INTO. Without a preserved branch the run's work exists
  // only in the original slot's working tree, so moving the record would
  // leave it behind — the original slot really is the only answer.
  if (!workspace?.detachedAt) {
    return taken(MachineParkEligibilityCodes.restoreSlotTaken, takenReason);
  }
  const handle = record.recoveryHandle;
  if (!handle) {
    return taken(MachineParkEligibilityCodes.restoreSlotTaken, takenReason);
  }
  const { activeRunSlotIds, findBestSlot, parkPreservedSlotIds } = await ctx.loadSlotScoring();
  const occupied = activeRunSlotIds(ctx.deps.allRuns(), run.id);
  // Same machine only. A run's workspace, its tmux session, and its resources
  // are all host-local, so a cross-machine move is a different feature.
  const remaining = new Set(
    fleet.slots
      .filter(
        (slot) =>
          slot.machine === record.machine &&
          slot.slot !== record.slotId &&
          !occupied.has(slot.slot),
      )
      .map((slot) => slot.slot),
  );
  // Asked BEFORE the runner's capability, and the order is the point: with
  // nowhere to move to, the original slot really is this run's only home and
  // `RESTORE_SLOT_TAKEN` — wait for it — is exactly the right answer.
  // Reporting a runner limitation first would blame the runner for a machine
  // that simply has no free slot, and send the operator looking for the wrong
  // fix.
  if (remaining.size === 0) {
    return taken(MachineParkEligibilityCodes.restoreSlotTaken, takenReason);
  }
  const warmSessionPortable =
    handle.version === 2 || ctx.deps.sessionPortability(handle.runnerId) === 'machine';
  const coldContinuationAvailable = Boolean(ctx.deps.reloadColdContinuation);
  if (handle.version === 1 && !warmSessionPortable && !coldContinuationAvailable) {
    return taken(
      MachineParkEligibilityCodes.restoreRehomeSessionNotPortable,
      `${takenReason}; runner '${handle.runnerId}' scopes its persisted session to the workspace it was recorded in, so it cannot be reloaded from another slot`,
    );
  }
  const projectConfigs = await ctx.deps.projectConfigs();
  // The same admission gate dispatch applies. Single-machine by construction,
  // so a rejection here means there is nowhere on this host to put the run.
  const pressureRejectedMachines = await ctx.deps.pressureRejectedMachines([record.machine]);
  if (pressureRejectedMachines.has(record.machine)) {
    return taken(
      MachineParkEligibilityCodes.restoreNoRehomeTarget,
      `${takenReason}, and '${record.machine}' is refusing dispatches under sustained pressure`,
    );
  }
  // Dispatch's detached-HEAD exemption, so a slot whose HEAD another park
  // preserved is scored idle here exactly as it is for a new run — without it
  // a freed sibling carries the stale-branch penalty and loses to nothing.
  const parkPreserved = parkPreservedSlotIds(ctx.deps.allRuns());
  const rejected: string[] = [];
  // Ask dispatch for its best remaining candidate, prove it, and on a failed
  // proof drop just that one and ask again. Scoring stays dispatch's and the
  // proofs stay ours, without this code reimplementing either.
  while (remaining.size > 0) {
    const candidate = findBestSlot(fleet.slots, run.project, {
      allowedSlots: [...remaining],
      targetBranch: workspace.branch,
      familyId: run.familyId,
      ...(run.lane ? { lane: run.lane } : {}),
      ...(run.variant ? { variant: run.variant } : {}),
      ...(run.prepareProfile ? { requiredPrepareProfile: run.prepareProfile } : {}),
      projectConfigs,
      pressureRejectedMachines,
      parkPreservedSlotIds: parkPreserved,
    });
    if (!candidate) break;
    remaining.delete(candidate.slot);
    const refuse = (reason: string): void => {
      rejected.push(`${candidate.slot}: ${reason}`);
    };
    const availability = await slotAcceptsRestore(ctx, candidate.slot, run.id);
    if (!availability.ok) {
      refuse(availability.reason);
      continue;
    }
    // The run as it WOULD be at the candidate. Every workspace and host probe
    // resolves its slot vars from `run.slotId`, so this is what asks them the
    // question about the target rather than about the slot being left.
    const runAtCandidate: Run = { ...run, slotId: candidate.slot };
    const inspection = await inspectRestoreWorkspace(ctx, runAtCandidate, workspace);
    if (!inspection.ok) {
      refuse(inspection.reason);
      continue;
    }
    const missing = record.resourceManifest.resources
      .map((resource) => resource.resourceId)
      .filter((resourceId) => !candidate.resources?.[resourceId]);
    if (missing.length > 0) {
      refuse(`declares no ${missing.join(', ')}`);
      continue;
    }
    if (handle.version === 2) {
      try {
        if (!ctx.deps.rehomeNativeHandle) {
          throw new Error('Native relocation capability is unavailable');
        }
        const native = await ctx.deps.rehomeNativeHandle(run, handle, candidate.slot);
        return {
          ok: true,
          slotId: candidate.slot,
          handle: native,
          host: { ok: true, disposition: 'rehost', recoveryHandle: native },
          reloadTier: 'warm-session',
        };
      } catch (error) {
        const reason = messageOf(error);
        if (
          coldContinuationAvailable &&
          /workspace-bound|sibling worktree|resumeAcrossWorkspaces|does not support recovery/i.test(
            reason,
          )
        ) {
          const coldHandle: MachinePauseNativeRecoveryHandle = {
            ...handle,
            slotId: candidate.slot,
            relocation: { fromSlotId: handle.slotId, fromCwd: handle.cwd },
          };
          const host = ctx.deps.inspectColdContinuationHost
            ? await ctx.deps.inspectColdContinuationHost(runAtCandidate, coldHandle)
            : ({ ok: true, disposition: 'rehost', recoveryHandle: coldHandle } as const);
          if (!host.ok) {
            refuse(host.reason);
            continue;
          }
          return {
            ok: true,
            slotId: candidate.slot,
            handle: coldHandle,
            host,
            reloadTier: 'cold-continuation',
          };
        }
        refuse(reason);
        continue;
      }
    }
    // The handle names the ORIGINAL slot's tmux session, which the candidate
    // does not own. Re-binding it is what makes the host question answerable
    // at all; for Tier-1 the runner session id and path carry through, while
    // for Tier-2 cold continuation a fresh turn launches into this pane.
    let session: string;
    try {
      session = await ctx.deps.resolveSlotSession(candidate.slot);
    } catch (error) {
      refuse(`tmux session is unresolvable: ${messageOf(error)}`);
      continue;
    }
    const rehomedHandle = rehomeParkHandleSession(handle, session, ctx.deps.now());
    if (!rehomedHandle) {
      refuse('the recovery handle names no exact tmux window to re-host into');
      continue;
    }
    const reloadTier: MachineParkReloadTier = warmSessionPortable
      ? 'warm-session'
      : 'cold-continuation';
    // No ownership evidence, deliberately: the candidate's rows have never
    // named this run, so nothing there is this restore's to adopt. Any live
    // occupant is someone else's and the plan refuses it.
    const host =
      reloadTier === 'cold-continuation' && ctx.deps.inspectColdContinuationHost
        ? await ctx.deps.inspectColdContinuationHost(runAtCandidate, rehomedHandle)
        : await ctx.deps.inspectParkHost(runAtCandidate, rehomedHandle);
    if (!host.ok) {
      refuse(host.reason);
      continue;
    }
    return { ok: true, slotId: candidate.slot, handle: rehomedHandle, host, reloadTier };
  }
  return taken(
    MachineParkEligibilityCodes.restoreNoRehomeTarget,
    `${takenReason}, and no other slot on '${record.machine}' could take the run${
      rejected.length ? ` (${rejected.join('; ')})` : ''
    }`,
  );
}
