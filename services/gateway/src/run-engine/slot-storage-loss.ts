// slot-storage-loss.ts — what the engine does when the volume under a slot goes away or comes back.
import type { FleetStatus, Run, RunStatus } from '@farmslot/protocol';

import { withoutCleanupSignal } from '../core/cleanup-scope.js';
import { readSlotRow } from '../core/index.js';
import {
  onSlotMountReported,
  onSlotStorageChange,
  readSlotStorageError,
  type SlotStorageChange,
  slotStorageError,
} from '../fleet/slot-storage.js';
import { getRun, listRuns, updateRunStep } from '../runs/store.js';
import { runWithSystemOriginator } from '../security/work-originator.js';

import { runSupersededSince } from './run-generation.js';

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

/** A run the loss caught, as it was then. */
interface LostRun {
  runId: string;
  generation: number;
  reason: string;
}

/** Which runs use each lost slot now. The disk can be back before their turn comes. */
function findLostRuns(slotIds: readonly string[]): Map<string, LostRun[]> {
  const lost = new Map<string, LostRun[]>(slotIds.map((slotId) => [slotId, []]));
  if (!slotIds.length) return lost;
  for (const run of listRuns({ active: true }).runs) {
    const caught = run.slotId ? lost.get(run.slotId) : undefined;
    if (!run.slotId || !caught || !USES_CHECKOUT.has(run.status)) continue;
    const reason = slotStorageError(run.slotId);
    if (!reason) continue;
    caught.push({ runId: run.id, generation: run.engineState?.generation ?? 0, reason });
  }
  return lost;
}

async function failLostRun(
  { runId, generation, reason }: LostRun,
  engine: StorageLossEngine,
): Promise<void> {
  const run = getRun(runId);
  // An operator replayed, paused or cancelled it, or its own step failed it, in the meantime.
  if (!run || runSupersededSince(run, generation) || !USES_CHECKOUT.has(run.status)) return;
  await failRun(run, reason, engine);
}

async function finishInterruptedCleanup(slotId: string): Promise<void> {
  const { reconcileOccupiedHold } = await import('../run-lifecycle/stale-hold-reclaim.js');
  await reconcileOccupiedHold(slotId);
}

async function reprobeSlots(slotIds: ReadonlySet<string>, reprobe: FleetReprobe): Promise<void> {
  const { fleet } = await reprobe();
  const { sendWatchInstructions } = await import('../fleet/resource-manager.js');
  const machines = new Set(
    fleet.slots.filter((slot) => slotIds.has(slot.slot)).map((slot) => slot.machine),
  );
  // Watches are not started for an unavailable slot, and one from before holds a dead path.
  for (const machine of machines) await sendWatchInstructions(machine);
}

/**
 * Each slot's changes are handled in order: a disk can drop again while its slot is being
 * restored. Slots do not wait for each other, so one slow cleanup holds up only its own slot.
 */
export function startSlotStorageReactions(
  engine: StorageLossEngine,
  reprobe: FleetReprobe,
): () => void {
  const queues = new Map<string, Promise<void>>();
  const enqueue = (slotId: string, work: () => Promise<void>): void => {
    const next = (queues.get(slotId) ?? Promise.resolve()).then(work).catch((error: unknown) =>
      // The held-slot pass retries an unfinished cleanup every minute.
      console.error(`[storage] ${slotId}: volume change not settled: ${(error as Error).message}`),
    );
    queues.set(slotId, next);
    void next.then(() => {
      if (queues.get(slotId) === next) queues.delete(slotId);
    });
  };

  // One probe covers the whole fleet, so slots that come back during one share the next.
  const restored = new Set<string>();
  let probing = false;
  const probeRestored = async (): Promise<void> => {
    if (probing) return;
    probing = true;
    try {
      while (restored.size) {
        const slotIds = new Set(restored);
        restored.clear();
        await reprobeSlots(slotIds, reprobe).catch((error: unknown) =>
          console.error(
            `[storage] ${[...slotIds].join(', ')}: not probed after its volume returned: ${(error as Error).message}`,
          ),
        );
      }
    } finally {
      probing = false;
    }
  };

  const react = (change: SlotStorageChange): void => {
    for (const [slotId, runs] of findLostRuns(change.lost))
      enqueue(slotId, async () => {
        for (const run of runs) await failLostRun(run, engine);
      });
    for (const slotId of change.restored)
      enqueue(slotId, async () => {
        try {
          await finishInterruptedCleanup(slotId);
        } finally {
          restored.add(slotId);
          void probeRestored();
        }
      });
    // Back in use, but the volume was never confirmed mounted: the held cleanup stays held.
    for (const slotId of change.unreported ?? [])
      enqueue(slotId, async () => {
        restored.add(slotId);
        void probeRestored();
      });
  };
  // A report that a volume is mounted finishes a cleanup that waited for it, even one this
  // gateway never saw lost (it restarted during the outage).
  const confirmMounted = (slotIds: string[]): void => {
    for (const slotId of slotIds)
      enqueue(slotId, async () => {
        const row = await readSlotRow(slotId);
        const { holdAwaitingMount } = await import('../run-lifecycle/cleanup-hold.js');
        if (row && holdAwaitingMount(row)) await finishInterruptedCleanup(slotId);
      });
  };
  // A change surfaces in whatever was running: a node's request, another run's cleanup. The
  // reaction is the gateway's own, so it stops workers as their recorded owner, not as that caller.
  const system =
    <T>(react: (value: T) => void) =>
    (value: T) =>
      runWithSystemOriginator(() => withoutCleanupSignal(() => react(value)));
  const stopChanges = onSlotStorageChange(system(react));
  const stopMounts = onSlotMountReported(system(confirmMounted));
  return () => {
    stopChanges();
    stopMounts();
  };
}
