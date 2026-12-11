import {
  Events,
  isTerminalRunStatus,
  type Run,
  slotRecoveryEligibility,
  type SlotWorkspace,
} from '@farmslot/protocol';
import { isRecord } from '@farmslot/protocol/recipe';

import type { EventEmitter } from '../methods/slot/shared.js';

import { resolveIdleReturnParkRunId } from './slot-release-policy.js';
import { parksBranchCommits } from './validation-run-commits.js';

export interface RetainedIdleCheckout {
  slotId: string;
  branch: string;
  headSha: string;
}

export type SafeIdleSlotResult =
  | { kind: 'ready' }
  | { kind: 'local-work' | 'unavailable'; reason: string };

export function checkoutBeforeIdleReturn(run: Run): RetainedIdleCheckout | undefined {
  const value = run.steps.find((step) => step.name === 'prepare')?.outputs
    ?.checkoutBeforeIdleReturn;
  if (
    !isRecord(value) ||
    typeof value.slotId !== 'string' ||
    typeof value.branch !== 'string' ||
    typeof value.headSha !== 'string'
  )
    return undefined;
  return { slotId: value.slotId, branch: value.branch, headSha: value.headSha };
}

async function retainCheckout(
  slotId: string,
  workspace: SlotWorkspace,
  runId?: string,
): Promise<void> {
  const { getAllRuns, getRun, persistRunNow, updateRunStep } = await import('../runs/store.js');
  for (const run of getAllRuns()) {
    if (!isTerminalRunStatus(run.status) || !run.steps.some((step) => step.name === 'prepare'))
      continue;
    if (
      run.id !== runId &&
      run.id !== workspace.currentRunId &&
      !(run.slotId === slotId && run.branch === workspace.branch)
    )
      continue;
    // A later run on the same branch cannot rewrite historical replay evidence.
    if (checkoutBeforeIdleReturn(run) && run.id !== runId && run.id !== workspace.currentRunId)
      continue;
    const step = run.steps.find((step) => step.name === 'prepare')!;
    updateRunStep(run.id, 'prepare', {
      outputs: {
        ...step.outputs,
        checkoutBeforeIdleReturn: { slotId, branch: workspace.branch, headSha: workspace.headSha },
      },
    });
    await persistRunNow(getRun(run.id)!, 'checkout before safe idle return');
  }
}

/** No cleanup is necessary for an unowned primary checkout already at the verified default. */
function atVerifiedDefault(workspace: SlotWorkspace): boolean {
  return (
    !workspace.currentRunId &&
    !workspace.recoveryId &&
    workspace.branch === workspace.defaultBranch &&
    workspace.publication === 'baseline' &&
    !workspace.dirtyCount
  );
}

/** Dispatch reads every free candidate at once; past this budget a candidate counts as not clean. */
export const CLEAN_IDLE_PROBE_BUDGET_MS = 8_000;

/**
 * Whether a free slot is reusable as it stands, read with status-probe budgets and no fetch:
 * HEAD matching the remote default is the positive evidence. Dispatch takes such a slot
 * without recovering anything; any doubt answers false and leaves the slot to recovery.
 */
export async function cleanIdleSlot(
  slotId: string,
  budgetMs = CLEAN_IDLE_PROBE_BUDGET_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[find-slot] clean probe of ${slotId} passed ${budgetMs} ms; not clean`);
      resolve(false);
    }, budgetMs);
  });
  try {
    return await Promise.race([readCleanIdleSlot(slotId), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function readCleanIdleSlot(slotId: string): Promise<boolean> {
  try {
    const { inspectSlotWorkspace } = await import('../methods/slot/workspace.js');
    const { loadFleetStatus } = await import('../fleet/state.js');
    const workspace = await inspectSlotWorkspace(slotId, { baselineOnly: true });
    const slot = (await loadFleetStatus(true)).slots.find((candidate) => candidate.slot === slotId);
    const eligibility = slotRecoveryEligibility(
      slot ? { ...slot, workspace, workspaceError: undefined } : undefined,
    );
    return eligibility.allowed && !eligibility.confirmationRequired && atVerifiedDefault(workspace);
  } catch (error) {
    console.warn(`[find-slot] clean probe of ${slotId} failed: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Restore the Git of an ended blind trial that still isolates this checkout, while the slot
 * row stays as observed. Resolves whether anything was restored.
 */
async function healLeftoverBlindTrialGit(slotId: string, epoch?: number): Promise<boolean> {
  const { loadSlotVars } = await import('../core/config.js');
  const { readSlotRow } = await import('../core/state.js');
  const { restoreLeftoverBlindTrialGit } = await import('../evals/blind-trial-leftover.js');
  const observed = await readSlotRow(slotId);
  if (!observed || (epoch !== undefined && Number(observed.slot_epoch) !== epoch)) return false;
  const restored = await restoreLeftoverBlindTrialGit(await loadSlotVars(slotId), async () => {
    const row = await readSlotRow(slotId);
    if (
      !row ||
      row.slot_epoch !== observed.slot_epoch ||
      row.current_run_id !== observed.current_run_id ||
      row.phase === 'releasing'
    )
      throw new Error('Slot ownership changed before idle return');
  });
  return restored !== null;
}

/** Automatic callers use the same positive evidence and fenced recovery as fleet release. */
export async function reuseSafeIdleSlot(
  slotId: string,
  emit: EventEmitter,
  expected?: {
    epoch: number;
    runId: string | null;
    recordRunId?: string;
    /** A finished blind trial: its commits are a retained branch and its first output is frozen. */
    retainedCandidate?: boolean;
    /** Only this head may be parked (an ownerless checkout COMPLETE already released). */
    parkHeadSha?: string;
    /**
     * Refuse unless the checkout is exactly the recorded run head on its branch with a clean tree,
     * so an automatic retry never resets work anyone added after the release.
     */
    exactHead?: boolean;
  },
): Promise<SafeIdleSlotResult> {
  try {
    // Keep the recovery graph lazy: replay also consumes the pure receipt reader.
    const { inspectSlotWorkspace } = await import('../methods/slot/workspace.js');
    const { loadFleetStatus } = await import('../fleet/state.js');
    const workspace = await inspectSlotWorkspace(slotId, { fetch: true }).catch(
      async (error: unknown) => {
        // Isolated Git a blind trial left behind refuses the fetch; a heal answers it.
        const healed = await healLeftoverBlindTrialGit(slotId, expected?.epoch).catch(
          (heal: unknown) => {
            throw new Error(`${(error as Error).message}; ${(heal as Error).message}`);
          },
        );
        if (!healed) throw error;
        return inspectSlotWorkspace(slotId, { fetch: true });
      },
    );
    if (
      expected &&
      (workspace.epoch !== expected.epoch ||
        workspace.currentRunId !== expected.runId ||
        workspace.cleanupRunId ||
        workspace.handoffRunId)
    )
      return { kind: 'unavailable', reason: 'Slot ownership changed before idle return' };
    const { slotRecoveryAdmission } = await import('../methods/slot/recovery-admission.js');
    const { refusal } = await slotRecoveryAdmission(slotId, workspace);
    if (refusal) return { kind: 'unavailable', reason: refusal.detail };
    // Publication and dirt never grant ownership; the fenced recovery saves them first.
    let parkRunId: string | undefined;
    let parkHeadSha: string | undefined;
    if (expected?.recordRunId && !workspace.dirtyCount) {
      const { getRunWithArchived } = await import('../runs/store.js');
      const owner = await getRunWithArchived(expected.recordRunId);
      const recordedHead = expected.parkHeadSha ?? owner?.releasedCheckout?.headSha;
      parkRunId = resolveIdleReturnParkRunId(owner, workspace, recordedHead);
      if (parkRunId) parkHeadSha = workspace.headSha;
    }
    if (atVerifiedDefault(workspace)) return { kind: 'ready' };
    if (
      expected?.exactHead &&
      (!parkRunId || workspace.dirtyCount || workspace.headSha !== expected.parkHeadSha)
    )
      return {
        kind: 'unavailable',
        reason: 'Checkout changed since the run released it; it is not returned automatically',
      };
    await retainCheckout(slotId, workspace, expected?.recordRunId);
    const { recoverSlotWorkspace } = await import('../methods/slot/recover-workspace.js');
    const result = await recoverSlotWorkspace(
      {
        slotId,
        release: true,
        mode: 'safe',
        expectedWorkspace: workspace,
      },
      emit,
      undefined,
      {
        skipRecycle: true,
        ...(parkRunId ? { parkRunId, parkHeadSha } : {}),
        // Recovery inspects again: the strict return holds for what it finds, too.
        ...(expected?.exactHead ? { exactWorkspace: true } : {}),
      },
    );
    if (result.refreshed) emit(Events.FLEET_UPDATED, { fleet: await loadFleetStatus(true) });
    return result.refreshed
      ? { kind: 'ready' }
      : {
          kind: 'unavailable',
          reason: result.detail ?? result.reason ?? 'Safe recovery did not finish',
        };
  } catch (error) {
    // A candidate failure is an explicit result: selection tries others; settlement reports retention.
    return { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * COMPLETE releases an artifact-only run's slot ownership but keeps its checkout, so the run's
 * close or archive finds no slot to release while the picker and prepare still refuse its
 * unpushed commits (c9562e49 on mini-mmt-3). For an unowned slot still on the finished run's
 * branch, return it to idle through the same fenced recovery, parking those commits.
 */
export async function returnReleasedCheckoutToIdle(
  run: Run,
  emit: EventEmitter,
  options?: { exactHead?: boolean },
): Promise<SafeIdleSlotResult | null> {
  const released = run.releasedCheckout;
  if (
    !run.slotId ||
    !isTerminalRunStatus(run.status) ||
    !parksBranchCommits(run) ||
    released?.slotId !== run.slotId
  )
    return null;
  const { readSlotRow } = await import('../core/state.js');
  const row = await readSlotRow(run.slotId);
  if (!row || row.current_run_id || row.cleanup_run_id || row.handoff_run_id) return null;
  const result = await reuseSafeIdleSlot(run.slotId, emit, {
    epoch: Number(row.slot_epoch) || 0,
    runId: null,
    recordRunId: run.id,
    parkHeadSha: released.headSha,
    ...(options?.exactHead ? { exactHead: true } : {}),
  });
  if (result.kind === 'ready') {
    const { clearCheckoutRetainedNote } = await import('./slot-teardown.js');
    await clearCheckoutRetainedNote(run);
  } else if (!options?.exactHead)
    // The automatic retry throttles its own log.
    console.warn(
      `[slot.release] ${run.slotId}: released checkout of run ${run.id.slice(0, 8)} stays: ${result.reason}`,
    );
  return result;
}
