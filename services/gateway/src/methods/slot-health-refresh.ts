// slot-health-refresh.ts — re-probe one slot when its resource comes up, instead of leaving its
// saved health until the next whole-fleet refresh.
import { rewriteStatusFile } from '../core/index.js';
import { loadFleetStatus } from '../fleet/state.js';
import { listRuns } from '../runs/store.js';

import {
  buildFleetRefreshSnapshot,
  checkAllSlots,
  checkSSHPerMachine,
  fleetRefreshSettled,
  loadAllPools,
} from './fleet.js';

/** Re-probes one slot and saves only its row; returns its health, or undefined off the pool. */
export async function refreshSlotHealth(slotId: string): Promise<string | undefined> {
  // A refresh already probing may have read this slot before its resource came up, and would
  // write that older row over this one.
  await fleetRefreshSettled();
  const { pools } = await loadAllPools();
  const pool = pools.find((entry) => entry.slots.some((slot) => slot.id === slotId));
  if (!pool) return undefined;
  const slotIdx = pool.slots.findIndex((slot) => slot.id === slotId);
  const results = await checkAllSlots([{ pool, slotIdx }], await checkSSHPerMachine([pool]));
  await rewriteStatusFile((current) => {
    const rows = current?.slots ?? [];
    const { slots } = buildFleetRefreshSnapshot(rows, results, listRuns({ active: true }).runs, '');
    const refreshed = slots.find((row) => row.slot === slotId);
    // `checked_at` dates the whole fleet's probes, so one slot's leaves it alone.
    return {
      ...current,
      slots: rows.map((row) => (row.slot === slotId && refreshed ? refreshed : row)),
    };
  });
  await loadFleetStatus(true);
  return results[0]?.cdp;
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
