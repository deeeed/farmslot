/**
 * ADR-088: while a lead close changes a checkout, nothing may release or reset its slot. The fence
 * is on the slot row, so it also covers a cleanup command that outlives the gateway that started
 * it. On the slot's host that command leaves its PID and start time under the fence's token; a
 * fence whose command has ended is cleared by the next release, reset or close, so it holds no
 * slot for longer than its command runs.
 */
import { randomUUID } from 'node:crypto';

import type { Run } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { SlotCloseFence } from '../core/slot-status-row.js';
import { readSlotRow, SLOT_PHASE_RELEASING, updateSlotStatusIf } from '../core/state.js';

/** Tokens of the closes this process is carrying out. */
const settling = new Set<string>();

export const checkoutFenceRefusal = (slotId: string, fence: SlotCloseFence, why = '') =>
  `Slot ${slotId} is being settled by the close of run ${fence.run_id}${why}; try again once that is done`;

/** Clears the slot's fence once its cleanup command is over. Returns why the fence still stands. */
export async function reconcileCheckoutFence(slotId: string): Promise<string | null> {
  const fence = (await readSlotRow(slotId))?.close_fence;
  if (!fence) return null;
  if (settling.has(fence.token)) return checkoutFenceRefusal(slotId, fence);
  return clearEndedFence(slotId, fence);
}

/** Given a run, another run's fence is not its concern: the slot was handed on. */
export async function assertCheckoutSettled(slotId: string, runId?: string): Promise<void> {
  if (runId && (await readSlotRow(slotId))?.close_fence?.run_id !== runId) return;
  const standing = await reconcileCheckoutFence(slotId);
  if (standing) throw new GatewayMethodError('INVALID_STATE', standing);
}

async function clearEndedFence(slotId: string, fence: SlotCloseFence): Promise<string | null> {
  const [{ loadSlotVars }, { runLeadCheckoutProgram }] = await Promise.all([
    import('../core/index.js'),
    import('../host-services/lead-checkout-command.js'),
  ]);
  try {
    const vars = await loadSlotVars(slotId);
    const { running, pid } = await runLeadCheckoutProgram(vars, 'probe', { token: fence.token });
    if (running) return checkoutFenceRefusal(slotId, fence, ` (process ${pid})`);
  } catch (error) {
    // Not knowing is a reason to wait, and it is returned as one.
    return checkoutFenceRefusal(
      slotId,
      fence,
      `, and its cleanup could not be checked (${(error as Error).message})`,
    );
  }
  await updateSlotStatusIf(slotId, (row) => row.close_fence?.token === fence.token, {
    close_fence: null,
  });
  return null;
}

/** Runs `settle` with the run's slot fenced. Its one cleanup command must carry the token. */
export async function withCheckoutFence<T>(
  run: Run,
  settle: (token: string) => Promise<T>,
): Promise<T> {
  const slotId = run.slotId!;
  await assertCheckoutSettled(slotId);
  const fence = { run_id: run.id, token: randomUUID(), since: new Date().toISOString() };
  settling.add(fence.token);
  try {
    const fenced = await updateSlotStatusIf(
      slotId,
      (row) =>
        row.current_run_id === run.id && !row.close_fence && row.phase !== SLOT_PHASE_RELEASING,
      { close_fence: fence },
    );
    if (!fenced)
      throw new GatewayMethodError('INVALID_STATE', `${slotId} no longer belongs to this run`);
    try {
      return await settle(fence.token);
    } finally {
      const standing = await clearEndedFence(slotId, fence);
      if (standing) console.warn(`[run.close] ${standing}`);
    }
  } finally {
    settling.delete(fence.token);
  }
}
