// disk-volumes.ts — per-volume free space for the farm paths a host serves, read with statfs.
// One statfs and one stat per probed path; no child process.
import { stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { NodeDiskVolume, NodeSystemMetrics } from '../contracts/slots.js';

import { expandHome } from './farmslot-home.js';

/** Nearest existing ancestor: a farm path that is not created yet still sits on a volume. */
async function existingAncestor(target: string): Promise<string> {
  let probe = path.resolve(target);
  for (;;) {
    try {
      await stat(probe);
      return probe;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(probe);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === probe) throw error;
      probe = parent;
    }
  }
}

/**
 * The distinct volumes behind `paths`, tightest (least free) first. Free space is what an
 * unprivileged writer gets (`bavail`), the same reading the heavy-write floor uses.
 */
export async function collectDiskVolumes(paths: readonly string[]): Promise<NodeDiskVolume[]> {
  const byDevice = new Map<number, NodeDiskVolume>();
  for (const target of paths) {
    const probe = await existingAncestor(target);
    const [{ dev }, fs] = await Promise.all([stat(probe), statfs(probe)]);
    if (byDevice.has(dev)) continue;
    const totalBytes = fs.blocks * fs.bsize;
    const freeBytes = fs.bavail * fs.bsize;
    // df's Use%: used over what used plus unprivileged free could hold.
    const usedBytes = totalBytes - fs.bfree * fs.bsize;
    const usable = usedBytes + freeBytes;
    byDevice.set(dev, {
      path: target,
      freeBytes,
      totalBytes,
      usedPercent: usable > 0 ? Math.ceil((usedBytes / usable) * 100) : 0,
    });
  }
  return [...byDevice.values()].sort((a, b) => a.freeBytes - b.freeBytes);
}

/** The farm paths whose volumes a host reports: its root disk, home, and configured stores. */
export function farmDiskPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    '/',
    os.homedir(),
    ...[env.FARMSLOT_HOME, env.FARMSLOT_RUNS_DIR]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value))
      .map((value) => path.resolve(expandHome(value))),
  ];
}

export type DiskMetrics = Pick<
  NodeSystemMetrics,
  'diskPercent' | 'diskFreeBytes' | 'diskTotalBytes' | 'diskUsedPercent' | 'diskVolumes'
>;

/**
 * Disk fields of a metrics sample. `diskPercent` stays the root volume's used percent; the
 * byte fields describe the tightest volume, which is the one that fills first.
 */
export async function collectDiskMetrics(paths: readonly string[]): Promise<DiskMetrics> {
  const volumes = await collectDiskVolumes(paths);
  const tightest = volumes[0];
  const root = volumes.find((volume) => volume.path === '/') ?? tightest;
  return {
    diskPercent: root?.usedPercent ?? 0,
    ...(tightest
      ? {
          diskFreeBytes: tightest.freeBytes,
          diskTotalBytes: tightest.totalBytes,
          diskUsedPercent: tightest.usedPercent,
          diskVolumes: volumes,
        }
      : {}),
  };
}
