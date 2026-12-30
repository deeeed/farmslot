// fleet/node-disk.ts — disk alerts for node health samples: the dispatch floor every client
// renders, and one gateway warning each time a node's disk alert level rises.
import {
  DISK_GB,
  type DiskAlertLevel,
  DISPATCH_DISK_FLOOR_DEFAULT_GB,
  isSmallRoot,
  machineDiskAlertText,
  machineDiskStatus,
  type MachineHealth,
  type NodeSystemMetrics,
  SMALL_ROOT_CRITICAL_FREE_RATIO,
} from '@farmslot/protocol';

import { reportGatewayWarning } from '../chat/copilot-observer.js';
import { isGatewayTestProcess } from '../core/isolated-test-path.js';

/**
 * The floor in bytes; 0 turns it off. Gateway test processes default to none, like the
 * heavy-write floor: CI runners and dev machines run the suite with far less than 50 GB free.
 */
export function dispatchDiskFloorBytes(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): number {
  const raw = env.FARMSLOT_DISPATCH_DISK_FLOOR_GB?.trim();
  const gb = raw
    ? Number(raw)
    : isGatewayTestProcess(env, argv)
      ? 0
      : DISPATCH_DISK_FLOOR_DEFAULT_GB;
  return (Number.isFinite(gb) && gb >= 0 ? gb : DISPATCH_DISK_FLOOR_DEFAULT_GB) * DISK_GB;
}

const LEVEL_RANK = { ok: 0, warn: 1, critical: 2 } as const;
/** Free space a volume must regain above a threshold before its alert level drops again. */
const DISK_ALERT_HYSTERESIS_BYTES = 5 * DISK_GB;
/** The same margin for a small root, whose limits are a share of its size. */
const SMALL_ROOT_HYSTERESIS_RATIO = 0.05;
/** Last alerted level per machine; survives offline flaps so a reconnect does not re-alert. */
const alertedLevels = new Map<string, DiskAlertLevel>();

/** The alert level `next` would have with every volume short of the hysteresis margin. */
function settledDiskLevel(next: MachineHealth): DiskAlertLevel {
  const { system } = next;
  if (!system) return 'ok';
  const volumes = system.diskVolumes ?? [];
  const reduced: MachineHealth = {
    ...next,
    system: {
      ...system,
      ...(system.diskFreeBytes !== undefined
        ? { diskFreeBytes: Math.max(0, system.diskFreeBytes - DISK_ALERT_HYSTERESIS_BYTES) }
        : {}),
      diskVolumes: volumes.map((volume) => {
        const margin = isSmallRoot(volume, volumes)
          ? volume.totalBytes * SMALL_ROOT_HYSTERESIS_RATIO
          : DISK_ALERT_HYSTERESIS_BYTES;
        return { ...volume, freeBytes: Math.max(0, volume.freeBytes - margin) };
      }),
    },
  };
  return machineDiskStatus(reduced)?.level ?? 'ok';
}

/**
 * Point the sample's byte fields at the tightest volume that holds the workload. The dispatch
 * floor is held against them here and in every client. A small root counts only once it is
 * critical by its own share, since it can never reach a floor sized for workload volumes.
 */
function withWorkloadDiskBytes(system: NodeSystemMetrics): NodeSystemMetrics {
  const volumes = system.diskVolumes ?? [];
  const [tightest] = volumes
    .filter(
      (volume) =>
        !isSmallRoot(volume, volumes) ||
        volume.freeBytes / volume.totalBytes < SMALL_ROOT_CRITICAL_FREE_RATIO,
    )
    .sort((a, b) => a.freeBytes - b.freeBytes);
  if (!tightest) return system;
  return {
    ...system,
    diskFreeBytes: tightest.freeBytes,
    diskTotalBytes: tightest.totalBytes,
    diskUsedPercent: tightest.usedPercent,
  };
}

/**
 * Stamp the dispatch floor and warn once each time `next` rises into a worse disk alert level.
 * The level only drops back once every volume clears its own limit by the hysteresis margin.
 */
export function applyDiskAlert(next: MachineHealth): void {
  const floor = dispatchDiskFloorBytes();
  if (floor > 0) next.diskFloorBytes = floor;
  if (next.system) next.system = withWorkloadDiskBytes(next.system);
  const disk = machineDiskStatus(next);
  if (!disk) return;
  const alerted = alertedLevels.get(next.machine) ?? 'ok';
  if (LEVEL_RANK[disk.level] < LEVEL_RANK[alerted]) {
    const settled = settledDiskLevel(next);
    if (LEVEL_RANK[settled] < LEVEL_RANK[alerted]) alertedLevels.set(next.machine, settled);
    return;
  }
  if (LEVEL_RANK[disk.level] === LEVEL_RANK[alerted]) return;
  alertedLevels.set(next.machine, disk.level);
  reportGatewayWarning(
    'node.disk-space',
    `Node ${next.machine} ${machineDiskAlertText(next)}${disk.path ? ` on ${disk.path}` : ''}`,
    disk.level === 'critical' ? 'error' : 'warn',
  );
}
