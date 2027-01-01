// slot-health-refresh.ts — re-probe one slot when its resource comes up, instead of leaving its
// saved health until the next whole-fleet refresh.
import { rewriteStatusFile } from '../core/index.js';
import { readSlotRow } from '../core/state.js';
import { loadFleetStatus } from '../fleet/state.js';
import { listRuns } from '../runs/store.js';

import {
  buildFleetRefreshSnapshot,
  checkAllSlots,
  checkSSHPerMachine,
  fleetHealthRefresh,
  loadAllPools,
  withFollowUpRefresh,
} from './fleet.js';
import { newestSlotChecks } from './fleet-slot-check.js';

/** Re-probes one slot and saves only its row; returns its health, or undefined off the pool. */
export async function refreshSlotHealth(slotId: string): Promise<string | undefined> {
  const { pools } = await loadAllPools();
  const pool = pools.find((entry) => entry.slots.some((slot) => slot.id === slotId));
  if (!pool) return undefined;
  if (!(await readSlotRow(slotId))) {
    // Only a whole refresh adds rows, or rebuilds a missing status file.
    const { fleet } = await fleetHealthRefresh();
    return fleet.slots.find((slot) => slot.slot === slotId)?.health.cdp;
  }
  const slotIdx = pool.slots.findIndex((slot) => slot.id === slotId);
  const results = await checkAllSlots([{ pool, slotIdx }], await checkSSHPerMachine([pool]));
  await rewriteStatusFile((current) => {
    const rows = current?.slots ?? [];
    // Refused, not written: replacing an unreadable file with this one row would lose the rest.
    if (!rows.some((row) => row.slot === slotId))
      throw new Error(`the saved row of ${slotId} is gone`);
    const [refreshed] = buildFleetRefreshSnapshot(
      rows.filter((row) => row.slot === slotId),
      newestSlotChecks(results),
      // Another slot's run has no row here, which would read as its lost lease.
      listRuns({ active: true }).runs.filter((run) => run.slotId === slotId),
      '',
    ).slots;
    // `checked_at` dates the whole fleet's probes, so one slot's leaves it alone.
    return {
      ...current,
      slots: rows.map((row) => (row.slot === slotId ? refreshed : row)),
    };
  });
  await loadFleetStatus(true);
  return results[0]?.cdp;
}

const machineRefreshes = new Map<string, ReturnType<typeof withFollowUpRefresh<boolean>>>();

/**
 * Re-probe one machine's pool slots and update only its saved rows. Used on node reconnect
 * when persisted rows still carry stale `ssh: 'FAIL'` from an offline refresh. A call arriving
 * while an earlier refresh is probing an older connection queues one follow-up refresh.
 */
export function refreshMachineHealth(machine: string): Promise<boolean> {
  let runner = machineRefreshes.get(machine);
  if (!runner) {
    runner = withFollowUpRefresh(() => refreshMachineHealthOnce(machine));
    machineRefreshes.set(machine, runner);
  }
  return runner.refresh();
}

async function refreshMachineHealthOnce(machine: string): Promise<boolean> {
  const { pools } = await loadAllPools();
  const machinePools = pools.filter((entry) => entry.machine === machine);
  if (machinePools.length === 0) return false;
  const entries = machinePools.flatMap((pool) =>
    pool.slots.map((_slot, slotIdx) => ({ pool, slotIdx })),
  );
  if (entries.length === 0) return false;
  const slotIds = new Set(entries.map(({ pool, slotIdx }) => pool.slots[slotIdx].id));
  const results = await checkAllSlots(entries, await checkSSHPerMachine(machinePools));
  let updated = false;
  await rewriteStatusFile((current) => {
    const rows = current?.slots ?? [];
    const matching = rows.filter((row) => slotIds.has(String(row.slot)));
    // Refused, not written: replacing an unreadable or empty status file would lose every slot.
    if (!current || matching.length === 0) throw new Error(`the saved rows of ${machine} are gone`);
    const refreshed = buildFleetRefreshSnapshot(
      matching,
      newestSlotChecks(results).filter((result) =>
        matching.some((row) => row.slot === result.slot),
      ),
      listRuns({ active: true }).runs.filter((run) =>
        Boolean(run.slotId && slotIds.has(run.slotId)),
      ),
      '',
    ).slots;
    const bySlot = new Map(refreshed.map((row) => [String(row.slot), row]));
    updated = bySlot.size > 0;
    return {
      ...current,
      slots: rows.map((row) => bySlot.get(String(row.slot)) ?? row),
    };
  });
  if (updated) await loadFleetStatus(true);
  return updated;
}

/** A browser's process is up well before its runtime answers, so OFF is asked again twice. */
const RECHECK_DELAYS_MS = [2_000, 15_000, 60_000];

export interface SlotHealthRefresher {
  slotStarted(slotId: string): void;
  stop(): void;
}

export function createSlotHealthRefresher(
  refresh: (slotId: string) => Promise<string | undefined> = refreshSlotHealth,
  delaysMs: readonly number[] = RECHECK_DELAYS_MS,
): SlotHealthRefresher {
  const scheduled = new Map<string, symbol>();
  const timers = new Map<string, NodeJS.Timeout>();
  const schedule = (slotId: string, attempt: number, token: symbol): void => {
    const timer = setTimeout(() => {
      timers.delete(slotId);
      refresh(slotId)
        .catch((error: unknown) => {
          // The saved row stays; the next attempt or fleet refresh probes again.
          console.error(`[fleet.refresh] ${slotId}: health refresh failed: ${String(error)}`);
          return 'OFF';
        })
        .then((health) => {
          if (scheduled.get(slotId) !== token) return;
          if (health === 'OFF' && attempt + 1 < delaysMs.length)
            schedule(slotId, attempt + 1, token);
          else scheduled.delete(slotId);
        });
    }, delaysMs[attempt]);
    timer.unref();
    timers.set(slotId, timer);
  };
  return {
    // A start while one is pending restarts the wait, so a launch's resources share a probe.
    slotStarted(slotId) {
      clearTimeout(timers.get(slotId));
      const token = Symbol(slotId);
      scheduled.set(slotId, token);
      schedule(slotId, 0, token);
    },
    stop() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      scheduled.clear();
    },
  };
}
