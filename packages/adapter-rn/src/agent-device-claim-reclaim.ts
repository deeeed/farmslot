// Reclaims a device whose agent-device daemon outlived its own state directory. A deleted checkout
// or preflight directory leaves the detached daemon running and its device claim in place, and
// agent-device neither releases that claim nor lets anyone else open the device.
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  daemonStopRefusal,
  readDeviceClaims,
  runDeviceCli,
  stopDaemon,
} from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';
import { isRecord } from '@farmslot/protocol';

const ORPHANED = 'owner-state-dir-gone';

export interface DeviceClaimTarget {
  platform: 'ios' | 'android';
  serial?: string;
  udid?: string;
}

export interface DeviceClaimReclaimOptions {
  /** The agent-device CLI entry; the installed package's own by default. */
  cliPath?: string;
}

/** The device key of an open refused by an orphaned claim; undefined for every other failure. */
function orphanedClaimKey(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'DEVICE_IN_USE') return;
  const details = 'details' in error ? error.details : undefined;
  if (!isRecord(details) || details.classification !== ORPHANED) return;
  return typeof details.deviceKey === 'string' ? details.deviceKey : undefined;
}

/** The CLI of the agent-device package this module imports, which exposes only its ESM entry. */
export async function installedCliPath(): Promise<string> {
  let directory = path.dirname(fileURLToPath(import.meta.resolve('agent-device')));
  for (;;) {
    const manifest = path.join(directory, 'package.json');
    try {
      const parsed: unknown = JSON.parse(await readFile(manifest, 'utf8'));
      if (isRecord(parsed) && parsed.name === 'agent-device')
        return path.join(directory, 'bin', 'agent-device.mjs');
    } catch (error) {
      // Directories between the entry file and the package root have no manifest.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('The agent-device package root was not found.');
    directory = parent;
  }
}

async function pathIsGone(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return true;
    throw error;
  }
}

/**
 * Frees the device an open was refused for, when its claim is provably orphaned: agent-device
 * calls it `owner-state-dir-gone`, that directory is missing on disk, and the owner is a detached
 * agent-device daemon holding no other device. Returns whether the open is worth retrying; false
 * means nothing was stopped, or the daemon ignored SIGTERM.
 */
export async function reclaimOrphanedDevice(
  openError: unknown,
  target: DeviceClaimTarget,
  options: DeviceClaimReclaimOptions = {},
): Promise<boolean> {
  const deviceKey = orphanedClaimKey(openError);
  if (!deviceKey) return false;
  const cliPath = options.cliPath ?? (await installedCliPath());
  const claims = await readDeviceClaims(cliPath);
  if (!claims) return false;
  const claim = claims.find((entry) => entry?.deviceKey === deviceKey);
  const targetId = target.udid ?? target.serial;
  if (!claim || claim.classification !== ORPHANED) return false;
  if (targetId && claim.deviceId.toLowerCase() !== targetId.toLowerCase()) return false;
  if (!(await pathIsGone(claim.stateDir)) || (await daemonStopRefusal(claims, claim))) return false;

  console.warn(
    `[agent-device] stopping orphaned daemon ${claim.pid}: it holds ${claim.deviceId} but its state directory ${claim.stateDir} is gone`,
  );
  if (!(await stopDaemon(claim.pid))) return false;
  try {
    await runDeviceCli(cliPath, [
      'release',
      '--platform',
      target.platform,
      target.platform === 'ios' ? '--udid' : '--serial',
      claim.deviceId,
      '--stale',
    ]);
  } catch (error) {
    // The owner is gone, so the retried open settles its claim itself or names what still holds it.
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[agent-device] releasing the claim on ${claim.deviceId} failed: ${reason}`);
  }
  return true;
}
