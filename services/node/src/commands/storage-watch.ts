// storage-watch.ts — Watch the external volumes this node's slots live on.
// The gateway sends the checkouts; the node reports which are unavailable, now and on every change.

import {
  storageVolumeError,
  storageVolumeRoot,
  type StorageVolumeWatch,
  watchStorageVolumes,
} from '@farmslot/capabilities/storage-volume';
import type { NodeStorageReport } from '@farmslot/protocol';

let watch: StorageVolumeWatch | undefined;

function readStorage(paths: readonly string[]): NodeStorageReport {
  return {
    unavailable: paths.flatMap((path) => {
      const error = storageVolumeError(path);
      return error ? [{ path, volume: volumeOf(path), error }] : [];
    }),
  };
}

function volumeOf(path: string): string {
  try {
    return storageVolumeRoot(path) ?? path;
  } catch {
    // The error beside it already says why this path could not be resolved.
    return path;
  }
}

/** Replaces the previous watch. Returns the state now; `changed` hears only different states. */
export function startStorageWatch(
  paths: readonly string[],
  changed: (report: NodeStorageReport) => void,
): NodeStorageReport {
  stopStorageWatch();
  let last = readStorage(paths);
  watch = watchStorageVolumes(volumeRoots(paths), () => {
    const next = readStorage(paths);
    if (JSON.stringify(next) === JSON.stringify(last)) return;
    last = next;
    changed(next);
  });
  return last;
}

/** The volumes to watch. A checkout can be the root of its volume. */
function volumeRoots(paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    try {
      return storageVolumeRoot(path) ?? [];
    } catch {
      // A path that cannot be resolved (a symlink loop, no permission) is reported, not watched.
      return [];
    }
  });
}

export function stopStorageWatch(): void {
  watch?.close();
  watch = undefined;
}
