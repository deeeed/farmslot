// Stops of a finished run's slot resources that its cleanup could not confirm in time.
import { SLOT_CLEANUP_STOP_UNCONFIRMED, updateSlotStatusIf } from '../core/index.js';
import { runningStops } from '../fleet/running-stops.js';
import type { ResourceShutdownOutcome } from '../fleet/slot-cleanup.js';

// A hook still running past this holds its slot, not every slot's runtime controls (F330).
export const SHUTDOWN_HOOK_SETTLE_GRACE_MS = 30_000;

/** Resources whose stop hook ran without confirming; `late` holds those still running. */
export class UnconfirmedStops {
  readonly resourceIds: string[] = [];
  readonly late: Promise<ResourceShutdownOutcome | undefined>[] = [];

  add(resourceId: string, late?: Promise<ResourceShutdownOutcome | undefined>): void {
    this.resourceIds.push(resourceId);
    if (late) this.late.push(late);
  }

  get any(): boolean {
    return this.resourceIds.length > 0;
  }
}

/** A cleanup hold this gateway wrote, and the row it wrote it on. */
interface CleanupHold {
  slotId: string;
  runId: string;
  epoch: unknown;
  reason: string;
}

/** The last hold written per slot: a stop from an earlier one says nothing about it. */
const latestHold = new Map<string, CleanupHold>();

/**
 * Hands `hold` back to the held-slot pass once every hook that outlived its grace has ended in a
 * confirmed stop, or never ran: its own, and any an earlier cleanup of the slot left running. A
 * stop that failed keeps waiting for an operator, and so does one whose gateway restarted first:
 * nothing is left to say how it ended.
 */
export function retryHoldOnceStopped(hold: CleanupHold, stops: UnconfirmedStops | undefined): void {
  latestHold.set(hold.slotId, hold);
  if (!stops?.any || stops.late.length < stops.resourceIds.length) return;
  clearSettledHold(hold, stops).catch((error: Error) => {
    // The slot stays held for an operator, as it was before this check.
    console.error(`[teardown] slot=${hold.slotId} late stop not recorded: ${error.message}`);
  });
}

async function clearSettledHold(hold: CleanupHold, stops: UnconfirmedStops): Promise<void> {
  const outcomes = await Promise.all([...stops.late, ...runningStops(hold.slotId)]);
  if (!outcomes.every((outcome) => outcome && !stopUnconfirmed(outcome))) return;
  const cleared = await updateSlotStatusIf(
    hold.slotId,
    (row) =>
      latestHold.get(hold.slotId) === hold &&
      row.cleanup_run_id === hold.runId &&
      row.slot_epoch === hold.epoch &&
      row.lifecycle === 'held' &&
      row.phase === 'occupied' &&
      // An operator release that failed since wrote its own reason over this one.
      row.held_reason === hold.reason &&
      row[SLOT_CLEANUP_STOP_UNCONFIRMED] === true,
    { [SLOT_CLEANUP_STOP_UNCONFIRMED]: null },
  );
  if (cleared)
    console.log(
      `[teardown] slot=${hold.slotId} run=${hold.runId.slice(0, 8)}: ${stops.resourceIds.join(', ')} settled after the grace; the held slot is retried`,
    );
}

/** A hook ran, or may have, and did not confirm its stop. One that never ran is only retried. */
export function stopUnconfirmed(outcome: ResourceShutdownOutcome): boolean {
  return !outcome.torn && outcome.hookSent !== false;
}

/**
 * Waits a bounded time for a timed-out stop hook. Past it, `late` settles with what the hook
 * really did, and the caller keeps the device fenced until then.
 */
export async function settleShutdown(
  result: ResourceShutdownOutcome,
  pending: readonly Promise<ResourceShutdownOutcome>[],
  graceMs: number,
): Promise<{
  outcome: ResourceShutdownOutcome;
  late?: Promise<ResourceShutdownOutcome | undefined>;
}> {
  const settled = Promise.allSettled(pending).then((stops) => {
    for (const stop of stops)
      if (stop.status === 'fulfilled' && stop.value.resourceId === result.resourceId)
        return stop.value;
    return undefined;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    settled.then((stop) => stop ?? result),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), graceMs);
    }),
  ]);
  clearTimeout(timer);
  if (outcome) return { outcome };
  const reason = 'shutdown hook still running after its timeout';
  return { outcome: { ...result, torn: false, reason }, late: settled };
}
