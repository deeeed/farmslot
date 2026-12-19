// held-slot-reclaim.ts: frees slots whose hold no longer protects anything (MANUAL-000288).
import {
  cancelledHoldLimitMs,
  cancelledRunHoldReason,
  isHeldForResultDecision,
  type ProjectAutoRecycleConfig,
  type Run,
  sameSlotWorkspace,
  type SlotStatus,
  type SlotWorkspace,
} from '@farmslot/protocol';

import { withFarmGitConfig } from '../core/farm-git.js';
import { isGatewayDraining } from '../core/gateway-drain.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import {
  execOnSlot,
  loadProjectVars,
  loadSlotVars,
  readSlotRow,
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  type SlotVars,
} from '../core/index.js';
import { activePrepareSlots } from '../core/native-worker-exclusion.js';
import { shellQuote } from '../core/tmux.js';
import { recoveryFromRow } from '../fleet/slot-recovery.js';
import { loadFleetStatus, loadProjectConfigs } from '../fleet/state.js';
import { recoverSlotWorkspace } from '../methods/slot/recover-workspace.js';
import {
  detectLinkedWorktree,
  resolveSlotTrackingBranchFromProject,
} from '../methods/slot/slot-tracking.js';
import { readMovedSubmodulePointers } from '../methods/slot/submodule-pointers.js';
import { inspectSlotWorkspace } from '../methods/slot/workspace.js';
import { CANCELLED_OWNER_REASON } from '../methods/slot/workspace-owners.js';
import { isTerminalTeardownInFlight } from '../run-engine/terminal-teardown-registry.js';
import { getRun } from '../runs/store.js';

import { reclaimCancelledSlot } from './cancelled-slot-reclaim.js';

/**
 * Two holds that nothing else ends:
 *
 * - A failed workspace recovery. Its cause is often gone by the next try (a dev server or fixture
 *   hook that timed out, a Watchman cookie, a submodule left at an older commit), but the
 *   reconciler leaves it to an operator.
 * - A cancelled run's replay hold, once it expired or its pull request merged.
 *
 * Either is reclaimed only when a fresh inspection proves its checkout keeps no work: no local
 * change, and every commit merged into the default branch. Otherwise the hold stays. Parked
 * snapshots are Git refs of their own; nothing here writes or deletes one that exists.
 */
export type ReclaimableHold =
  | { kind: 'recovery'; key: string }
  | { kind: 'cancelled'; key: string; run: Run };

type SlotRow = Readonly<Record<string, unknown>>;

/** The hold on this row that a pass may look at, or null. Grants no permission to release it. */
export function reclaimableHold(
  slotId: string,
  row: SlotRow,
  ownerRun: Run | undefined,
): ReclaimableHold | null {
  if (
    row.enabled === false ||
    row.agent === 'working' ||
    row.phase === SLOT_PHASE_RELEASING ||
    row.handoff_run_id ||
    row[SLOT_CLEANUP_STOP_UNCONFIRMED] === true
  )
    return null;
  const held = row.lifecycle === 'held' && row.phase === 'occupied';
  if (row.workspace_recovery) {
    const recovery = recoveryFromRow(row);
    // A failed recovery can also read ready; dispatch refuses the slot either way.
    return recovery?.error && (held || row.lifecycle === 'ready')
      ? { kind: 'recovery', key: recovery.id }
      : null;
  }
  if (
    !held ||
    row.cleanup_run_id ||
    !ownerRun ||
    row.current_run_id !== ownerRun.id ||
    ownerRun.status !== 'cancelled' ||
    ownerRun.slotId !== slotId ||
    isHeldForResultDecision(ownerRun) ||
    row.held_reason !== cancelledRunHoldReason(ownerRun.id)
  )
    return null;
  return { kind: 'cancelled', key: ownerRun.id, run: ownerRun };
}

/**
 * Why a cancelled run's hold may end now. `merged` needs a pull request whose commits the default
 * branch contains: a run cancelled before its first commit can read as merged too, and only expires.
 */
export function cancelledHoldEnd(
  run: Pick<Run, 'prNumber' | 'prState' | 'statusChangedAt' | 'updatedAt'>,
  publication: SlotWorkspace['publication'],
  config: ProjectAutoRecycleConfig | undefined,
  now: number,
): 'expired' | 'merged' | null {
  const limit = cancelledHoldLimitMs(config);
  if (limit === null) return null;
  // A fast-forward merge leaves the checkout exactly at the default branch.
  const merged =
    run.prState === 'MERGED'
      ? publication === 'merged' || publication === 'baseline'
      : !!run.prNumber && publication === 'merged';
  if (merged) return 'merged';
  const since = Date.parse(run.statusChangedAt ?? run.updatedAt);
  return Number.isFinite(since) && now - since >= limit ? 'expired' : null;
}

/**
 * The publication covers HEAD only, but the reset also moves the local branch the slot idles on.
 * Says so when that branch has commits of its own; a squash-merged one counts as unmerged.
 */
async function unmergedIdleBranch(
  vars: SlotVars,
  current: string,
  defaultBranch: string,
): Promise<string | null> {
  const project = await loadProjectVars(vars.projectName);
  const linked = await detectLinkedWorktree(vars);
  const target = resolveSlotTrackingBranchFromProject(project.projectJson, vars, project, linked);
  if (target === current) return null;
  const git = `git -C ${shellQuote(vars.remoteRepo)}`;
  const ref = shellQuote(`refs/heads/${target}`);
  const result = await execOnSlot(
    vars,
    withFarmGitConfig(
      `if ${git} show-ref --verify --quiet ${ref}; then ${git} rev-list --count ${ref} --not ${shellQuote(`refs/remotes/origin/${defaultBranch}`)}; else echo 0; fi`,
    ),
    { cwd: '/', noRetry: true },
  );
  const count = result.stdout.trim();
  if (result.exitCode !== 0 || !/^\d+$/.test(count))
    return `the commits of its ${target} branch could not be read`;
  return count === '0' ? null : `its ${target} branch has ${count} unmerged commit(s)`;
}

/** Why this checkout must stay as it is, or null when resetting it would lose nothing. */
export async function checkoutKeepsWork(
  slotId: string,
  workspace: SlotWorkspace,
): Promise<string | null> {
  if (workspace.protectedReason && workspace.protectedReason !== CANCELLED_OWNER_REASON)
    return workspace.protectedReason;
  if (workspace.error) return workspace.error;
  if (workspace.publication !== 'baseline' && workspace.publication !== 'merged')
    return workspace.publication === 'unknown'
      ? 'it is not known whether its commits are merged'
      : `its commits are ${workspace.publication} but not merged`;
  const { defaultBranch } = workspace;
  if (!defaultBranch) return 'its default branch is unknown';
  const vars = await loadSlotVars(slotId);
  const idle = await unmergedIdleBranch(vars, workspace.branch, defaultBranch);
  if (idle) return idle;
  if (!workspace.dirtyCount) return null;
  const moved = await readMovedSubmodulePointers(vars, defaultBranch);
  const changed = workspace.dirtyCount - moved.length;
  return changed ? `it has ${changed} local change${changed === 1 ? '' : 's'}` : null;
}

export const HELD_RECLAIM_MIN_MS = 5 * 60_000;
export const HELD_RECLAIM_MAX_MS = 60 * 60_000;

interface HoldState {
  key: string;
  nextAttemptAt: number;
  backoffMs: number;
  lastReason?: string;
}

const states = new Map<string, HoldState>();
let passInFlight = false;

/** For tests: forget per-slot attempt state. */
export function resetHeldSlotReclaimState(): void {
  states.clear();
  passInFlight = false;
}

/**
 * One pass over the fleet; overlapping calls are dropped. A hold is first tried five minutes after
 * it is seen, then backs off to once an hour. Rows are read from memory; only a due hold runs Git.
 */
export async function reclaimHeldSlots(
  absentNode: (slotId: string) => Promise<string | null>,
  now: () => number = Date.now,
): Promise<void> {
  if (passInFlight || isGatewayDraining() || isGatewayShuttingDown()) return;
  passInFlight = true;
  try {
    const seen = new Set<string>();
    for (const slot of (await loadFleetStatus()).slots) {
      if (!slot.enabled || slot.missingFromPool) continue;
      const row = await readSlotRow(slot.slot);
      const owner =
        typeof row?.current_run_id === 'string' ? getRun(row.current_run_id) : undefined;
      const hold = row && reclaimableHold(slot.slot, row, owner);
      if (!hold) continue;
      seen.add(slot.slot);
      await tryHold(slot, hold, absentNode, now());
    }
    // A slot that was freed or claimed starts afresh next time.
    for (const slotId of [...states.keys()]) if (!seen.has(slotId)) states.delete(slotId);
  } finally {
    passInFlight = false;
  }
}

async function tryHold(
  slot: SlotStatus,
  hold: ReclaimableHold,
  absentNode: (slotId: string) => Promise<string | null>,
  now: number,
): Promise<void> {
  const slotId = slot.slot;
  let state = states.get(slotId);
  if (!state || state.key !== hold.key) {
    state = { key: hold.key, nextAttemptAt: now + HELD_RECLAIM_MIN_MS, backoffMs: 0 };
    states.set(slotId, state);
  }
  if (now < state.nextAttemptAt) return;
  if (activePrepareSlots.has(slotId) || isTerminalTeardownInFlight(slotId)) return;
  if (await absentNode(slotId)) return;
  state.backoffMs = Math.min(
    HELD_RECLAIM_MAX_MS,
    Math.max(HELD_RECLAIM_MIN_MS, state.backoffMs * 2),
  );
  state.nextAttemptAt = now + state.backoffMs;
  let kept: string | null;
  try {
    kept = await (hold.kind === 'recovery'
      ? retryRecovery(slotId)
      : endCancelledHold(slot, hold.run, now));
  } catch (error) {
    // One slot's failure is its own: it is logged, its hold stays, and the pass goes on.
    kept = error instanceof Error ? error.message : String(error);
  }
  if (kept === null) {
    states.delete(slotId);
    console.log(
      `[slot.reclaim] ${JSON.stringify({ event: 'slot.hold-reclaimed', slotId, hold: hold.kind, key: hold.key })}`,
    );
  } else if (state.lastReason !== kept) {
    state.lastReason = kept;
    console.log(`[slot.reclaim] ${slotId}: ${hold.kind} hold stays: ${kept}`);
  }
}

/** Run the failed recovery again on exactly the checkout just inspected; null when it is ready. */
async function retryRecovery(slotId: string): Promise<string | null> {
  const workspace = await inspectSlotWorkspace(slotId, { fetch: true, settledHold: true });
  const keeps = await checkoutKeepsWork(slotId, workspace);
  if (keeps) return keeps;
  const { broadcastEvent } = await import('../server.js');
  const result = await recoverSlotWorkspace(
    { slotId, release: true, recover: true, mode: 'safe', expectedWorkspace: workspace },
    broadcastEvent,
    undefined,
    { skipRecycle: true, exactWorkspace: true },
  );
  return result.refreshed ? null : (result.detail ?? result.reason ?? 'recovery did not finish');
}

async function endCancelledHold(slot: SlotStatus, run: Run, now: number): Promise<string | null> {
  const config = (await loadProjectConfigs()).find((item) => item.name === slot.project);
  // An unread `cancelled_hold_hours: 0` must not fall back to the default limit.
  if (!config) return `the settings of project ${slot.project} are unknown`;
  // Without a pull request only the age can end the hold, so do not read Git before then.
  const waiting = 'it is still kept for replay';
  if (!run.prNumber && !cancelledHoldEnd(run, 'unknown', config.auto_recycle, now)) return waiting;
  const workspace = await inspectSlotWorkspace(slot.slot, { fetch: true, settledHold: true });
  const reason = cancelledHoldEnd(run, workspace.publication, config.auto_recycle, now);
  if (!reason) return waiting;
  const keeps = await checkoutKeepsWork(slot.slot, workspace);
  if (keeps) return keeps;
  const unchanged = async () =>
    sameSlotWorkspace(workspace, await inspectSlotWorkspace(slot.slot, { network: false }));
  return (await reclaimCancelledSlot(slot.slot, { reason, unchanged }))
    ? null
    : 'its owner or checkout changed since the inspection, or its cleanup did not finish';
}
