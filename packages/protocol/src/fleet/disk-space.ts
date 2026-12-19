// disk-space.ts — shared disk alert levels and the dispatch disk floor check.
// Gauges and alerts in Command Center, Companion and the CLI read these; the gateway
// stamps the configured floor on MachineHealth so every client applies the same one.
import type { MachineHealth, SlotStatus } from '../contracts/slots.js';

/** Decimal gigabyte, matching the heavy-write floor (FARMSLOT_HEAVY_WRITE_FLOOR_GB). */
export const DISK_GB = 1e9;
/** Free space under which a node shows a disk warning. */
export const DISK_WARN_FREE_BYTES = 100 * DISK_GB;
/** Free space under which a node shows a critical disk alert. */
export const DISK_CRITICAL_FREE_BYTES = 50 * DISK_GB;
/** Free space a node keeps before it takes a new dispatch, unless the gateway configures another floor. */
export const DISPATCH_DISK_FLOOR_DEFAULT_GB = 50;

export type DiskAlertLevel = 'ok' | 'warn' | 'critical';

export function diskAlertLevel(freeBytes: number): DiskAlertLevel {
  if (freeBytes < DISK_CRITICAL_FREE_BYTES) return 'critical';
  if (freeBytes < DISK_WARN_FREE_BYTES) return 'warn';
  return 'ok';
}

export function formatDiskBytes(bytes: number): string {
  return `${(bytes / DISK_GB).toFixed(bytes < 10 * DISK_GB ? 1 : 0)} GB`;
}

export interface MachineDiskStatus {
  level: DiskAlertLevel;
  freeBytes: number;
  totalBytes: number;
  usedPercent: number;
  /** Farm path on the tightest volume. */
  path?: string;
}

/** Disk status of an online machine that reports byte-level disk telemetry; null otherwise. */
export function machineDiskStatus(machine: MachineHealth | undefined): MachineDiskStatus | null {
  const system = machine?.online ? machine.system : undefined;
  if (system?.diskFreeBytes === undefined || system.diskTotalBytes === undefined) return null;
  return {
    level: diskAlertLevel(system.diskFreeBytes),
    freeBytes: system.diskFreeBytes,
    totalBytes: system.diskTotalBytes,
    usedPercent: system.diskUsedPercent ?? system.diskPercent,
    path: system.diskVolumes?.[0]?.path,
  };
}

/** One-line alert text, e.g. "disk critical: 20 GB free of 994 GB (98%)"; null when ok or unknown. */
export function machineDiskAlertText(machine: MachineHealth | undefined): string | null {
  const disk = machineDiskStatus(machine);
  if (!disk || disk.level === 'ok') return null;
  return `disk ${disk.level}: ${formatDiskBytes(disk.freeBytes)} free of ${formatDiskBytes(disk.totalBytes)} (${disk.usedPercent}% used)`;
}

/**
 * Why a slot's node cannot take a new dispatch for lack of disk; null when it can or the
 * node has not reported free bytes yet. Unknown telemetry never blocks dispatch.
 */
export function slotDiskFloorBlocker(
  slot: Pick<SlotStatus, 'machine' | 'hostLoad'>,
): string | null {
  const free = slot.hostLoad?.diskFreeBytes;
  const floor = slot.hostLoad?.diskFloorBytes;
  if (free === undefined || !floor || free >= floor) return null;
  return diskFloorReason(slot.machine, free, floor);
}

export function diskFloorReason(machine: string, freeBytes: number, floorBytes: number): string {
  return `node ${machine} has ${formatDiskBytes(freeBytes)} free, under the ${formatDiskBytes(floorBytes)} dispatch disk floor (FARMSLOT_DISPATCH_DISK_FLOOR_GB); free space on ${machine} (\`farmslot fleet worktrees prune\` previews dead worktrees on the gateway host) or lower the floor`;
}
