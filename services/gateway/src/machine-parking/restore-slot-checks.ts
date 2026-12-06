import type { MachineParkRecord, MachineParkWorkspace, Run } from '@farmslot/protocol';

import { SLOT_PHASE_RELEASING } from '../core/index.js';
import type { RunnerParkHostOwnership } from '../runners/session-lifecycle.js';

import { messageOf } from './state-helpers.js';
import type { ParkingContext, ParkWorkspaceInspection, SlotRestoreAvailability } from './types.js';

/**
 * Whether the ORIGINAL slot can take its parked run back right now.
 *
 * ADR-054 restores into the original slot only, so this is the whole
 * question. It is deliberately read-only and deliberately strict: an owner
 * that is not us, a row mid-release, and a foreign warm-handoff reservation
 * each mean the slot belongs to someone else's transition, and taking it
 * would put two runs on one slot. An owner that IS us is accepted so a
 * re-driven restore, after a crash between the claim and the record write,
 * finishes instead of refusing its own landed claim.
 */
export async function slotAcceptsRestore(
  ctx: ParkingContext,
  slotId: string,
  runId: string,
): Promise<SlotRestoreAvailability> {
  const [row, { slotClaimBlockedByRelease }] = await Promise.all([
    ctx.deps.slotRow(slotId),
    ctx.loadSlotScoring(),
  ]);
  if (!row) {
    return {
      ok: false,
      kind: 'transient',
      reason: `slot '${slotId}' has no status row to restore into`,
    };
  }
  const owner =
    typeof row.current_run_id === 'string' && row.current_run_id ? row.current_run_id : null;
  if (owner && owner !== runId) {
    return {
      ok: false,
      kind: 'taken',
      reason: `slot '${slotId}' is now owned by run '${owner}'`,
    };
  }
  if (row.phase === SLOT_PHASE_RELEASING) {
    return { ok: false, kind: 'transient', reason: `slot '${slotId}' is mid-release` };
  }
  if (slotClaimBlockedByRelease(row) !== null) {
    return { ok: false, kind: 'transient', reason: `slot '${slotId}' remains occupied` };
  }
  const handoff = typeof row.handoff_run_id === 'string' ? row.handoff_run_id : '';
  if (handoff && handoff !== runId) {
    return {
      ok: false,
      kind: 'taken',
      reason: `slot '${slotId}' is reserved for a warm handoff to run '${handoff}'`,
    };
  }
  if (!owner && row.lifecycle !== 'ready') {
    return {
      ok: false,
      kind: 'transient',
      reason: `slot '${slotId}' is '${String(row.lifecycle ?? 'unknown')}', not ready`,
    };
  }
  return { ok: true };
}

/**
 * Whether the preserved branch can be checked back out.
 *
 * Two ways a successor can make that impossible, and both must refuse rather
 * than guess: uncommitted work in the tree (a checkout would carry someone
 * else's changes onto the parked branch), and a branch ref that no longer
 * sits at the tip the park detached from (the commits the operator is about
 * to publish are not the ones that would come back).
 */
export async function inspectRestoreWorkspace(
  ctx: ParkingContext,
  run: Run,
  workspace: MachineParkWorkspace,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let current: ParkWorkspaceInspection;
  try {
    current = await ctx.deps.inspectParkWorkspace(run);
  } catch (error) {
    return { ok: false, reason: messageOf(error) };
  }
  if (current.dirtyPaths.length > 0) {
    return {
      ok: false,
      reason: `the slot working tree has uncommitted changes (${current.dirtyPaths
        .slice(0, 10)
        .join(', ')}); checking '${workspace.branch}' out would carry them onto it`,
    };
  }
  let tip: string | null;
  try {
    tip = await ctx.deps.preservedBranchTip(run, workspace);
  } catch (error) {
    return { ok: false, reason: messageOf(error) };
  }
  const expectedBaseSha = workspace.baseSha ?? workspace.headSha;
  if (tip !== expectedBaseSha) {
    return {
      ok: false,
      reason: `branch '${workspace.branch}' is at ${tip ?? 'no ref'}, not the tip ${expectedBaseSha} the park detached from`,
    };
  }
  return { ok: true };
}

/**
 * Which panes this run may adopt a live worker from.
 *
 * A matching native session id proves the process is resuming this
 * CONVERSATION; a successor dispatched with the same `--resume` proves that
 * too. What it cannot prove is that the worker belongs to this Farmslot run.
 *
 * So the evidence has to be CURRENT, and the only current binding this
 * gateway records is the slot row: it names the run that owns the slot right
 * now. A historical pane id is not evidence — the pane it names was handed to
 * whoever took the slot next, and a same-conversation successor sitting in it
 * after its own row cleared would be adopted and then respawned over.
 *
 * Returns undefined unless the row names this run, and the caller then
 * refuses every live occupant rather than adopting one. That is deliberately
 * strict about the free-slot case: a live worker on a slot nobody owns is an
 * orphan, and orphans are not this restore's to take. Adoption only has to
 * work after the rebind, which is where a retry needs it.
 */
export async function parkHostOwnership(
  ctx: ParkingContext,
  run: Run,
  record: MachineParkRecord,
): Promise<RunnerParkHostOwnership | undefined> {
  const row = await ctx.deps.slotRow(record.slotId);
  const owner =
    row && typeof row.current_run_id === 'string' && row.current_run_id ? row.current_run_id : null;
  if (owner !== run.id) return undefined;
  const ownedPaneIds = [
    ...new Set(
      [
        record.recoveryHandle?.version === 1 ? record.recoveryHandle.target.paneId : undefined,
        ...(run.agentContexts ?? []).map((context) => context.target?.paneId),
      ].filter((paneId): paneId is string => Boolean(paneId)),
    ),
  ];
  return { runId: run.id, ownedPaneIds };
}
