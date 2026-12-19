// fleet/node-disk.ts — disk alerts for node health samples: the dispatch floor every client
// renders, and one gateway warning each time a node's disk alert level rises.
import {
  DISK_GB,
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

/** Stamp the dispatch floor and warn when `next` crosses into a worse disk alert level. */
export function applyDiskAlert(next: MachineHealth, previous: MachineHealth | undefined): void {
  const floor = dispatchDiskFloorBytes();
  if (floor > 0) next.diskFloorBytes = floor;
  const disk = machineDiskStatus(next);
  if (!disk) return;
  const before = machineDiskStatus(previous)?.level ?? 'ok';
  if (LEVEL_RANK[disk.level] <= LEVEL_RANK[before]) return;
  reportGatewayWarning(
    'node.disk-space',
    `Node ${next.machine} ${machineDiskAlertText(next)}${disk.path ? ` on ${disk.path}` : ''}`,
    disk.level === 'critical' ? 'error' : 'warn',
  );
}
