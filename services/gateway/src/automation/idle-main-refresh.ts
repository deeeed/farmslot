// idle-main-refresh.ts: opt-in periodic refresh of clean idle slots to the default branch
// (project.json `auto_recycle.refresh`), through the same fleet.refreshSlots path operators use.
import { randomUUID } from 'node:crypto';

import {
  Events,
  type FleetRefreshSlotRequest,
  type FleetRefreshSummaryEvent,
  idleRefreshIntervalMs,
  isTerminalRunStatus,
  type ProjectConfig,
  type Run,
  slotRecoveryEligibility,
  type SlotStatus,
  slotWorkspaceIdentity,
} from '@farmslot/protocol';

import { isGatewayDraining } from '../core/gateway-drain.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { activePrepareSlots } from '../core/native-worker-exclusion.js';
import { loadFleetStatus, loadProjectConfigs } from '../fleet/state.js';
import { isProjectOperationActive } from '../host-services/farm-packs.js';
import { isPackAutoUpdateMaintenanceActive } from '../host-services/pack-auto-update.js';
import { fleetRefreshSlots } from '../methods/fleet-refresh.js';
import { observeSlotWorkspaces } from '../methods/slot/workspace.js';
import { isTerminalTeardownInFlight } from '../run-engine/terminal-teardown-registry.js';
import { checkoutKeepsWork } from '../run-lifecycle/held-slot-reclaim.js';
import { getAllRuns } from '../runs/store.js';

type BroadcastFn = (event: string, payload: unknown) => void;

/** How often the schedule is checked; a project's own interval decides when it is due. */
const CHECK_INTERVAL_MS = 60_000;

/** The projects whose interval has passed. A project is first due one interval after it opts in. */
export function dueRefreshProjects(
  projects: readonly Pick<ProjectConfig, 'name' | 'auto_recycle'>[],
  lastRefreshAt: Map<string, number>,
  now: number,
): string[] {
  const due: string[] = [];
  for (const { name, auto_recycle } of projects) {
    const interval = idleRefreshIntervalMs(auto_recycle);
    const last = lastRefreshAt.get(name);
    if (interval === null) lastRefreshAt.delete(name);
    else if (last === undefined) lastRefreshAt.set(name, now);
    else if (now - last >= interval) due.push(name);
  }
  return due;
}

/** A ready slot nobody owns, waits for or is changing. */
export function idleRefreshCandidate(slot: SlotStatus, runs: readonly Run[]): boolean {
  return (
    slot.enabled &&
    slot.lifecycle === 'ready' &&
    slot.agent !== 'working' &&
    !slot.currentRunId &&
    !slot.cleanupRunId &&
    !slot.handoffRunId &&
    !activePrepareSlots.has(slot.slot) &&
    !isTerminalTeardownInFlight(slot.slot) &&
    // An unfinished run naming the slot (a pin, or a park that freed it) owns its next use.
    !runs.some(
      (run) =>
        !isTerminalRunStatus(run.status) &&
        (run.slotId === slot.slot || run.requestedSlotId === slot.slot),
    )
  );
}

/** The safe refresh request for an inspected candidate, or null when it needs or allows none. */
async function refreshRequest(slot: SlotStatus): Promise<FleetRefreshSlotRequest | null> {
  const work = slot.workspace;
  if (!work || !slotRecoveryEligibility(slot).bulkAllowed) return null;
  if (!work.behind && !work.remoteAdvanced && !work.dirtyCount) return null;
  if (await checkoutKeepsWork(slot.slot, work)) return null;
  return { slotId: slot.slot, mode: 'safe', expectedWorkspace: slotWorkspaceIdentity(work) };
}

export class IdleMainRefresher {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly lastRefreshAt = new Map<string, number>();
  private busy = false;

  constructor(
    private readonly broadcast: BroadcastFn,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    this.stop();
    this.timer = setInterval(() => {
      this.check().catch((error: unknown) => {
        console.error('[idle-refresh] check failed:', error);
      });
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Refresh the due projects' clean idle slots; resolves once they settled, with their ids. */
  async check(): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    try {
      const due = dueRefreshProjects(await loadProjectConfigs(), this.lastRefreshAt, this.now());
      if (
        !due.length ||
        isGatewayDraining() ||
        isGatewayShuttingDown() ||
        isPackAutoUpdateMaintenanceActive() ||
        isProjectOperationActive()
      )
        return [];
      for (const project of due) this.lastRefreshAt.set(project, this.now());
      const fleet = await loadFleetStatus(true);
      const runs = getAllRuns();
      const candidates = fleet.slots.filter(
        (slot) => due.includes(slot.project) && idleRefreshCandidate(slot, runs),
      );
      const requests: FleetRefreshSlotRequest[] = [];
      for (const slot of await observeSlotWorkspaces(candidates, fleet.slots)) {
        const request = await refreshRequest(slot).catch((error: unknown) => {
          // An unreadable checkout is skipped this time; the other slots still refresh.
          console.warn(`[idle-refresh] ${slot.slot} skipped: ${String(error)}`);
          return null;
        });
        if (request) requests.push(request);
      }
      if (requests.length) await this.refresh(requests);
      return requests.map((request) => request.slotId);
    } finally {
      this.busy = false;
    }
  }

  private async refresh(slots: FleetRefreshSlotRequest[]): Promise<void> {
    const requestId = `idle-main-refresh-${randomUUID()}`;
    const summary = new Promise<FleetRefreshSummaryEvent>((resolve, reject) => {
      const emit: BroadcastFn = (event, payload) => {
        this.broadcast(event, payload);
        if (event === Events.FLEET_REFRESH_SUMMARY) resolve(payload as FleetRefreshSummaryEvent);
      };
      // Work that appears after the inspection refuses the refresh instead of being reset.
      fleetRefreshSlots({ requestId, slots }, emit, { exactWorkspace: true }).catch(reject);
    });
    const { refreshed, skipped, failed } = await summary;
    console.log(
      `[idle-refresh] ${slots.length} clean idle slot(s): ${refreshed} refreshed, ${skipped} skipped, ${failed} failed`,
    );
  }
}

let refresher: IdleMainRefresher | undefined;

export function startIdleMainRefresh(broadcast: BroadcastFn): void {
  stopIdleMainRefresh();
  refresher = new IdleMainRefresher(broadcast);
  refresher.start();
}

export function stopIdleMainRefresh(): void {
  refresher?.stop();
  refresher = undefined;
}
