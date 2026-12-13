// slot-storage-loss.ts — what the engine does when the volume under a slot goes away or comes back.
import type { FleetStatus, Run, RunStatus } from '@farmslot/protocol';

import {
  onSlotStorageChange,
  readSlotStorageError,
  type SlotStorageChange,
  slotStorageError,
} from '../fleet/slot-storage.js';
import { getRun, listRuns, updateRunStep } from '../runs/store.js';

/**
 * Work that reads or writes the checkout right now. A run that waits for a person or for CI loses
 * nothing while the disk is away, and a completing run settles its own failure.
 */
const USES_CHECKOUT: ReadonlySet<RunStatus> = new Set([
  'writing-task',
  'preparing',
  'dispatching',
  'monitoring',
  'reviewing',
]);

export interface StorageLossEngine {
  /** Retire the run's engine loop, so nothing it still awaits writes to the run. */
  stopLoop(runId: string): void;
  /** Publish the failure, then clean up its slot. */
  fail(run: Run, reason: string): Promise<void>;
}

/** Probes the whole fleet again; the gateway's shared refresh. */
export type FleetReprobe = () => Promise<{ fleet: FleetStatus }>;

async function failRun(run: Run, reason: string, engine: StorageLossEngine): Promise<void> {
  console.warn(`[run-engine] run ${run.id.slice(0, 8)} on ${run.slotId} failed: ${reason}`);
  engine.stopLoop(run.id);
  for (const step of run.steps)
    if (step.status === 'running')
      updateRunStep(run.id, step.name, { status: 'failed', detail: reason });
    else if (step.status === 'pending') updateRunStep(run.id, step.name, { status: 'skipped' });
  await engine.fail(getRun(run.id) ?? run, reason);
}

/** A step failed: when its slot's volume is gone, that is the reason. True when the run is settled. */
export async function failRunIfStorageLost(
  runId: string,
  engine: StorageLossEngine,
  superseded: () => boolean,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run?.slotId || !USES_CHECKOUT.has(run.status)) return false;
  const reason = await readSlotStorageError(run.slotId);
  if (superseded()) return true;
  if (!reason) return false;
  await failRun(getRun(runId)!, reason, engine);
  return true;
}

async function settleLostSlots(
  slotIds: readonly string[],
  engine: StorageLossEngine,
): Promise<void> {
  const lost = new Set(slotIds);
  for (const run of listRuns({ active: true }).runs) {
    if (!run.slotId || !lost.has(run.slotId) || !USES_CHECKOUT.has(run.status)) continue;
    const reason = slotStorageError(run.slotId);
    if (reason) await failRun(run, reason, engine);
  }
}

/** The disk is back: finish the cleanups it interrupted, then probe the slots again. */
async function restoreSlots(slotIds: readonly string[], reprobe: FleetReprobe): Promise<void> {
  const { reconcileOccupiedHold } = await import('../run-lifecycle/stale-hold-reclaim.js');
  for (const slotId of slotIds)
    await reconcileOccupiedHold(slotId).catch((error: unknown) =>
      // The held-slot pass retries every minute; one slot must not keep the others waiting.
      console.warn(
        `[storage] ${slotId}: interrupted cleanup did not finish: ${(error as Error).message}`,
      ),
    );
  const { fleet } = await reprobe();
  const { sendWatchInstructions } = await import('../fleet/resource-manager.js');
  const restored = new Set(slotIds);
  const machines = new Set(
    fleet.slots.filter((slot) => restored.has(slot.slot)).map((slot) => slot.machine),
  );
  // Watches are not started for an unavailable slot, and one from before holds a dead path.
  for (const machine of machines) await sendWatchInstructions(machine);
}

/** Changes are handled one at a time: a disk can drop again while its slots are being restored. */
export function startSlotStorageReactions(
  engine: StorageLossEngine,
  reprobe: FleetReprobe,
): () => void {
  let last: Promise<void> = Promise.resolve();
  return onSlotStorageChange(({ lost, restored }: SlotStorageChange) => {
    last = last
      .then(async () => {
        if (lost.length) await settleLostSlots(lost, engine);
        if (restored.length) await restoreSlots(restored, reprobe);
      })
      .catch((error: unknown) =>
        console.error(`[storage] slot volume change not settled: ${(error as Error).message}`),
      );
  });
}
