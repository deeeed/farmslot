import type {
  BacklogItem,
  MachineHealth,
  PendingDecision,
  QueueItem,
  RunListRow,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';

import {
  buildSlotPendingWork,
  type SlotPendingWork,
} from '../work-graph/work-graph-execution-overlay.js';

export const EMPTY_FLEET_SLOTS: SlotStatus[] = [];

export interface FleetSyncDerivedState {
  machineHealthMap: Map<string, MachineHealth>;
  slotRuns: Map<string, RunListRow>;
  slotDecisions: Map<string, number>;
  slotPendingWork: Map<string, SlotPendingWork>;
}

export interface FleetSyncInputs {
  slots: SlotStatus[];
  machines: readonly MachineHealth[] | undefined;
  runs: RunListRow[];
  decisions: readonly PendingDecision[];
  queueItems: QueueItem[];
  backlogItems: BacklogItem[];
  workGraphs: WorkGraphProjection[];
  resolveSlotRun: (slotId: string) => RunListRow | null;
}

/**
 * Memoizes derived maps computed by `fleet-canvas.syncState` across high-frequency
 * state notifications so unrelated slice updates (e.g. PRs, GitHub quota, violations)
 * keep stable Map references and avoid unnecessary full-tree Lit re-renders.
 */
export class FleetCanvasSyncCache {
  private lastMachines: readonly MachineHealth[] | undefined;
  private lastMachineHealthMap = new Map<string, MachineHealth>();

  private lastRunSlots?: SlotStatus[];
  private lastRuns?: RunListRow[];
  private lastSlotRuns = new Map<string, RunListRow>();

  private lastDecisions?: readonly PendingDecision[];
  private lastSlotDecisions = new Map<string, number>();

  private lastPendingSlots?: SlotStatus[];
  private lastPendingQueue?: QueueItem[];
  private lastPendingRuns?: RunListRow[];
  private lastPendingBacklog?: BacklogItem[];
  private lastPendingGraphs?: WorkGraphProjection[];
  private lastSlotPendingWork = new Map<string, SlotPendingWork>();

  derive(inputs: FleetSyncInputs): FleetSyncDerivedState {
    if (inputs.machines !== this.lastMachines) {
      this.lastMachines = inputs.machines;
      this.lastMachineHealthMap = new Map(
        (inputs.machines ?? []).map((health) => [health.machine, health]),
      );
    }

    if (inputs.slots !== this.lastRunSlots || inputs.runs !== this.lastRuns) {
      this.lastRunSlots = inputs.slots;
      this.lastRuns = inputs.runs;
      const nextRuns = new Map<string, RunListRow>();
      for (const slot of inputs.slots) {
        const run = inputs.resolveSlotRun(slot.slot);
        if (run) nextRuns.set(slot.slot, run);
      }
      this.lastSlotRuns = nextRuns;
    }

    if (inputs.decisions !== this.lastDecisions) {
      this.lastDecisions = inputs.decisions;
      const nextDecisions = new Map<string, number>();
      for (const decision of inputs.decisions) {
        if (decision.slotId) {
          nextDecisions.set(decision.slotId, (nextDecisions.get(decision.slotId) ?? 0) + 1);
        }
      }
      this.lastSlotDecisions = nextDecisions;
    }

    if (
      inputs.slots !== this.lastPendingSlots ||
      inputs.queueItems !== this.lastPendingQueue ||
      inputs.runs !== this.lastPendingRuns ||
      inputs.backlogItems !== this.lastPendingBacklog ||
      inputs.workGraphs !== this.lastPendingGraphs
    ) {
      this.lastPendingSlots = inputs.slots;
      this.lastPendingQueue = inputs.queueItems;
      this.lastPendingRuns = inputs.runs;
      this.lastPendingBacklog = inputs.backlogItems;
      this.lastPendingGraphs = inputs.workGraphs;
      this.lastSlotPendingWork = buildSlotPendingWork({
        slots: inputs.slots,
        queueItems: inputs.queueItems,
        runs: inputs.runs,
        backlogItems: inputs.backlogItems,
        workGraphs: inputs.workGraphs,
        includeSchedulerReady: true,
      });
    }

    return {
      machineHealthMap: this.lastMachineHealthMap,
      slotRuns: this.lastSlotRuns,
      slotDecisions: this.lastSlotDecisions,
      slotPendingWork: this.lastSlotPendingWork,
    };
  }
}
