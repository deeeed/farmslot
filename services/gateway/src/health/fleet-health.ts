// The gateway's fleet health monitor, wired to its registry, doctor and event broadcast.
import {
  Events,
  type FleetHealthGetResult,
  type FleetHealthRefreshParams,
  type FleetHealthRefreshResult,
  type FleetHealthUpdatedPayload,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { gatewayDrainStatus, isMachineDraining } from '../core/gateway-drain.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { getAllNodes } from '../fleet/machine-registry.js';
import { gatewayBuild } from '../fleet/peer-versions.js';
import { onSlotResourceStarted } from '../fleet/resource-start-events.js';
import { loadFleetStatus, loadPoolConfigs } from '../fleet/state.js';
import { monitoredDoctorSections } from '../methods/gateway-doctor.js';
import { probeConnectedNodes } from '../methods/gateway-doctor-parity.js';
import { gatewayStatus } from '../methods/gateway-status.js';
import { createSlotHealthRefresher } from '../methods/slot-health-refresh.js';

import { FleetHealthMonitor } from './fleet-health-monitor.js';

type Broadcast = (event: string, payload: FleetHealthUpdatedPayload) => void;

function createMonitor(broadcast: Broadcast): FleetHealthMonitor {
  return new FleetHealthMonitor({
    build: {
      protocolVersion: PROTOCOL_VERSION,
      buildSha: gatewayBuild.buildSha,
      builtAt: gatewayBuild.builtAt,
    },
    version: async () => (await gatewayStatus(undefined, { legacyInterest: false })).version,
    uptimeSec: () => process.uptime(),
    drain: () => {
      const { drained: _drained, blocking: _blocking, ...state } = gatewayDrainStatus();
      return state;
    },
    isDraining: isMachineDraining,
    nodes: getAllNodes,
    fleet: async () => {
      const [fleet, pools] = await Promise.all([loadFleetStatus(), loadPoolConfigs()]);
      return {
        configured: [...new Set(pools.map(({ machine }) => machine))],
        machines: fleet.machines ?? [],
      };
    },
    section: (id) => monitoredDoctorSections[id](),
    probeParity: probeConnectedNodes,
    publish: (snapshot) => broadcast(Events.FLEET_HEALTH_UPDATED, { snapshot }),
    isStopping: isGatewayShuttingDown,
  });
}

/** Answers `fleet.health.get` before the monitor started; it runs nothing by itself. */
let monitor = createMonitor(() => {});

// A slot whose resource comes up is re-probed now, not at the next whole-fleet refresh.
const slotHealth = createSlotHealthRefresher();
let stopListening: (() => void) | undefined;

export function startFleetHealthMonitor(broadcast: Broadcast): void {
  stopFleetHealthMonitor();
  monitor = createMonitor(broadcast);
  monitor.start();
  stopListening = onSlotResourceStarted(slotHealth.slotStarted);
}

export function stopFleetHealthMonitor(): void {
  monitor.dispose();
  stopListening?.();
  stopListening = undefined;
  slotHealth.stop();
}
export const noteFleetNodeConnected = (machine: string) => monitor.nodeConnected(machine);
export const noteFleetNodeDisconnected = (machine: string) => monitor.nodeDisconnected(machine);

export const fleetHealthGet = (): FleetHealthGetResult => ({ snapshot: monitor.snapshot() });

export async function fleetHealthRefresh(
  params?: FleetHealthRefreshParams,
): Promise<FleetHealthRefreshResult> {
  return { snapshot: await monitor.refresh(params ?? {}) };
}
