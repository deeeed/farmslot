// fleet/node-disk.ts — disk alerts for node health samples: the dispatch floor every client
// renders, and one gateway warning each time a node's disk alert level rises.
import {
  DISK_GB,
  type DiskAlertLevel,
  DISPATCH_DISK_FLOOR_DEFAULT_GB,
  machineDiskAlertText,
  machineDiskStatus,
  type MachineHealth,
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
/**
 * Free space a volume must regain above a threshold before its alert level drops again: 5 GB, or
 * 5% of a volume under 100 GB, whose limits can be a share of its size.
 */
const DISK_ALERT_HYSTERESIS_BYTES = 5 * DISK_GB;
const DISK_ALERT_HYSTERESIS_RATIO = 0.05;
/** Last alerted level per machine; survives offline flaps so a reconnect does not re-alert. */
const alertedLevels = new Map<string, DiskAlertLevel>();

/** The alert level `next` would have with every volume short of the hysteresis margin. */
function settledDiskLevel(next: MachineHealth): DiskAlertLevel {
  const { system } = next;
  if (!system) return 'ok';
  const less = (freeBytes: number, totalBytes: number) =>
    Math.max(
      0,
      freeBytes - Math.min(DISK_ALERT_HYSTERESIS_BYTES, totalBytes * DISK_ALERT_HYSTERESIS_RATIO),
    );
  const { diskFreeBytes, diskTotalBytes, diskVolumes } = system;
  const reduced: MachineHealth = {
    ...next,
    system: {
      ...system,
      ...(diskFreeBytes !== undefined && diskTotalBytes !== undefined
        ? { diskFreeBytes: less(diskFreeBytes, diskTotalBytes) }
        : {}),
      ...(diskVolumes
        ? {
            diskVolumes: diskVolumes.map((volume) => ({
              ...volume,
              freeBytes: less(volume.freeBytes, volume.totalBytes),
            })),
          }
        : {}),
    },
  };
  return machineDiskStatus(reduced)?.level ?? 'ok';
}

/**
 * Stamp the dispatch floor and warn once each time `next` rises into a worse disk alert level.
 * The level only drops back once every volume clears its own limit by the hysteresis margin.
 */
export function applyDiskAlert(next: MachineHealth): void {
  const floor = dispatchDiskFloorBytes();
  if (floor > 0) next.diskFloorBytes = floor;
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
