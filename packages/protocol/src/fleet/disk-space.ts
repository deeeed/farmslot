// disk-space.ts — shared disk alert levels and the dispatch disk floor check.
// Gauges and alerts in Command Center, Companion and the CLI read these; the gateway
// stamps the configured floor on MachineHealth so every client applies the same one.
import type {
  MachineHealth,
  NodeDiskVolume,
  NodeSystemMetrics,
  SlotStatus,
} from '../contracts/slots.js';

/** Decimal gigabyte, matching the heavy-write floor (FARMSLOT_HEAVY_WRITE_FLOOR_GB). */
export const DISK_GB = 1e9;
/** Free space under which a node shows a disk warning. */
export const DISK_WARN_FREE_BYTES = 100 * DISK_GB;
/** Free space under which a node shows a critical disk alert. */
export const DISK_CRITICAL_FREE_BYTES = 50 * DISK_GB;
/** Limits for a small root partition beside the workload volumes: the free share of its size. */
export const SMALL_ROOT_WARN_FREE_RATIO = 0.25;
export const SMALL_ROOT_CRITICAL_FREE_RATIO = 0.15;
/** Free space a node keeps before it takes a new dispatch, unless the gateway configures another floor. */
export const DISPATCH_DISK_FLOOR_DEFAULT_GB = 50;

export type DiskAlertLevel = 'ok' | 'warn' | 'critical';

export function diskAlertLevel(freeBytes: number): DiskAlertLevel {
  if (freeBytes < DISK_CRITICAL_FREE_BYTES) return 'critical';
  if (freeBytes < DISK_WARN_FREE_BYTES) return 'warn';
  return 'ok';
}

/**
 * A root partition too small to ever clear the byte limits, on a host whose home or stores sit on
 * another volume. A volume that holds the workload keeps the byte limits at any size.
 */
export function isSmallRoot(volume: NodeDiskVolume, volumes: readonly NodeDiskVolume[]): boolean {
  return volume.path === '/' && volumes.length > 1 && volume.totalBytes < DISK_WARN_FREE_BYTES;
}

function volumeAlertLevel(
  volume: NodeDiskVolume,
  volumes: readonly NodeDiskVolume[],
): DiskAlertLevel {
  if (!isSmallRoot(volume, volumes)) return diskAlertLevel(volume.freeBytes);
  const freeRatio = volume.freeBytes / volume.totalBytes;
  if (freeRatio < SMALL_ROOT_CRITICAL_FREE_RATIO) return 'critical';
  return freeRatio < SMALL_ROOT_WARN_FREE_RATIO ? 'warn' : 'ok';
}

export function formatDiskBytes(bytes: number): string {
  return `${(bytes / DISK_GB).toFixed(bytes < 10 * DISK_GB ? 1 : 0)} GB`;
}

export interface MachineDiskStatus {
  level: DiskAlertLevel;
  freeBytes: number;
  totalBytes: number;
  usedPercent: number;
  /** Farm path on the reported volume. */
  path?: string;
}

const LEVEL_RANK = { ok: 0, warn: 1, critical: 2 } as const;

/**
 * The volume a machine's disk status describes: the worst alert first. At the same level a
 * workload volume comes before a small root partition, then the least free one.
 */
function reportedVolume(volumes: readonly NodeDiskVolume[]): NodeDiskVolume | undefined {
  const rank = (volume: NodeDiskVolume) => LEVEL_RANK[volumeAlertLevel(volume, volumes)];
  return [...volumes].sort(
    (a, b) =>
      rank(b) - rank(a) ||
      Number(isSmallRoot(a, volumes)) - Number(isSmallRoot(b, volumes)) ||
      a.freeBytes - b.freeBytes,
  )[0];
}

/** Disk status of an online machine that reports byte-level disk telemetry; null otherwise. */
export function machineDiskStatus(machine: MachineHealth | undefined): MachineDiskStatus | null {
  const system = machine?.online ? machine.system : undefined;
  if (system?.diskFreeBytes === undefined || system.diskTotalBytes === undefined) return null;
  const volumes = system.diskVolumes ?? [];
  const volume = reportedVolume(volumes);
  if (volume)
    return {
      level: volumeAlertLevel(volume, volumes),
      freeBytes: volume.freeBytes,
      totalBytes: volume.totalBytes,
      usedPercent: volume.usedPercent,
      path: volume.path,
    };
  // An older node reports only its tightest volume.
  return {
    level: diskAlertLevel(system.diskFreeBytes),
    freeBytes: system.diskFreeBytes,
    totalBytes: system.diskTotalBytes,
    usedPercent: system.diskUsedPercent ?? system.diskPercent,
  };
}

/**
 * Free bytes the dispatch floor is held against: the tightest volume that holds the workload. A
 * small root partition counts only once it is critical by its own share, since it can never reach
 * a floor sized for workload volumes.
 */
export function dispatchDiskFreeBytes(system: NodeSystemMetrics | undefined): number | undefined {
  const volumes = system?.diskVolumes ?? [];
  const held = volumes.filter(
    (volume) => !isSmallRoot(volume, volumes) || volumeAlertLevel(volume, volumes) === 'critical',
  );
  return held.length ? Math.min(...held.map((volume) => volume.freeBytes)) : system?.diskFreeBytes;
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
