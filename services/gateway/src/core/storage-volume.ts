import { statSync } from 'node:fs';
import path from 'node:path';

import { expandTilde } from '@farmslot/capabilities/fs-watch';
import { storageVolumeError, storageVolumeRoot } from '@farmslot/capabilities/storage-volume';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import { resolveRunsDir, runBundleRetentionSettings } from '@farmslot/run-bundle';
import { farmslotRoot } from '@farmslot/slot-config';

import { GatewayMethodError } from './method-error.js';

export {
  storageVolumeError,
  storageVolumeRoot,
  watchStorageVolumes,
} from '@farmslot/capabilities/storage-volume';

/** The device of `target`, or of its nearest existing ancestor while it does not exist. */
function storageDevice(target: string): number {
  for (let dir = path.resolve(expandTilde(target)); ; dir = path.dirname(dir)) {
    const info = statSync(dir, { throwIfNoEntry: false });
    if (info) return info.dev;
    if (path.dirname(dir) === dir) throw new Error(`No existing ancestor: ${target}`);
  }
}

/** Whether `target` lives on another volume than `local`; an unmounted external disk does. */
export function isSeparateStorageVolume(
  target: string,
  local: string,
  volumesRoot?: string,
): boolean {
  return (
    storageVolumeRoot(target, volumesRoot) !== storageVolumeRoot(local, volumesRoot) ||
    storageDevice(target) !== storageDevice(local)
  );
}

export function assertStorageVolumePresent(target: string, volumesRoot?: string): void {
  const error = storageVolumeError(target, volumesRoot);
  if (error) throw new Error(error);
}

/** The existing gateway store owners use these same configured roots. */
export function gatewayStorageRoots(): string[] {
  const home = farmslotHome();
  return [
    home,
    runBundleRetentionSettings(home).storeRoot ?? currentFarmPaths('gateway').data.runBundles,
    resolveRunsDir(farmslotRoot()),
    currentFarmPaths('gateway').data.runArchive,
  ];
}

export function gatewayStorageVolumeErrors(): string[] {
  return gatewayStorageRoots().flatMap((root) => {
    const error = storageVolumeError(root);
    return error ? [error] : [];
  });
}

/** Admission must check the stores later task creation needs before registering a run. */
export function assertGatewayStorageAvailable(): void {
  // A run-bundle store on its own volume is the cold tier: the hot local spool takes captures
  // while it is offline, so only the gateway's own stores gate new runs.
  const home = farmslotHome();
  const storeRoot = runBundleRetentionSettings(home).storeRoot;
  const cold =
    storeRoot && isSeparateStorageVolume(storeRoot, currentFarmPaths('gateway').data.runBundles)
      ? storeRoot
      : undefined;
  const errors = gatewayStorageRoots().flatMap((root) => {
    const error = root === cold ? undefined : storageVolumeError(root);
    return error ? [error] : [];
  });
  if (errors.length)
    throw new GatewayMethodError('STORAGE_UNAVAILABLE', errors.join('\n'), {
      userAction: 'Mount or reconnect the configured storage volume, then retry run creation.',
      details: { errors },
    });
}
