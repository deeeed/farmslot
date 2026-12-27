// Reclaims a device whose agent-device daemon outlived its own state directory. A deleted checkout
// or preflight directory leaves the detached daemon running and its device claim in place, and
// agent-device neither releases that claim nor lets anyone else open the device.
import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { isRecord } from '@farmslot/protocol';

const execFileAsync = promisify(execFile);

const ORPHANED = 'owner-state-dir-gone';
const CLI_TIMEOUT_MS = 30_000;
/** A daemon closes its sessions and its XCTest runner before it exits. */
const EXIT_WAIT_MS = 10_000;
const DAEMON_COMMAND = /\/agent-device\/dist\/src\/(?:internal\/)?daemon\.js(?:\s|$)/u;

export interface DeviceClaimTarget {
  platform: 'ios' | 'android';
  serial?: string;
  udid?: string;
}

export interface DeviceClaimReclaimOptions {
  /** The agent-device CLI entry; the installed package's own by default. */
  cliPath?: string;
}

interface StaleClaim {
  deviceKey: string;
  deviceId: string;
  classification: string;
  stateDir: string;
  pid: number;
  startTime: string | null;
}

/** The device key of an open refused by an orphaned claim; undefined for every other failure. */
function orphanedClaimKey(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'DEVICE_IN_USE') return;
  const details = 'details' in error ? error.details : undefined;
  if (!isRecord(details) || details.classification !== ORPHANED) return;
  return typeof details.deviceKey === 'string' ? details.deviceKey : undefined;
}

function parseStaleClaim(value: unknown): StaleClaim | undefined {
  if (!isRecord(value) || !isRecord(value.device) || !isRecord(value.owner)) return undefined;
  const { deviceKey, classification } = value;
  const { id: deviceId } = value.device;
  const { stateDir, pid, startTime } = value.owner;
  if (
    typeof deviceKey !== 'string' ||
    typeof classification !== 'string' ||
    typeof deviceId !== 'string' ||
    typeof stateDir !== 'string' ||
    !path.isAbsolute(stateDir) ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 1
  )
    return undefined;
  return {
    deviceKey,
    deviceId,
    classification,
    stateDir,
    pid,
    startTime: typeof startTime === 'string' ? startTime : null,
  };
}

async function installedCliPath(): Promise<string> {
  let directory = path.dirname(createRequire(import.meta.url).resolve('agent-device'));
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

/** Whether the claim's pid is still the detached agent-device daemon that recorded the claim. */
async function isOrphanDaemon(claim: StaleClaim): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'ps',
      ['-ww', '-p', String(claim.pid), '-o', 'ppid=,lstart=,command='],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
    ));
  } catch (error) {
    // ps exits 1 without output when the process is gone; there is nothing to stop then.
    if (error instanceof Error && 'code' in error && error.code === 1) return false;
    throw error;
  }
  const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/u.exec(stdout.trim());
  if (!match || match[1] !== '1' || !DAEMON_COMMAND.test(match[3]!)) return false;
  // macOS claims record `posix:<ms>`. Linux records boot id and clock ticks, which ps does not
  // print; agent-device has already compared those to classify the claim.
  return (
    !claim.startTime?.startsWith('posix:') || claim.startTime === `posix:${Date.parse(match[2]!)}`
  );
}

async function stopDaemon(pid: number): Promise<boolean> {
  const deadline = Date.now() + EXIT_WAIT_MS;
  let signal: NodeJS.Signals | 0 = 'SIGTERM';
  for (;;) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      throw error;
    }
    if (Date.now() >= deadline) return false;
    signal = 0;
    await delay(50);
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
  const cli = async (args: string[]) =>
    (
      await execFileAsync(process.execPath, [cliPath, 'device', ...args], {
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
      })
    ).stdout;
  // Every device's stale claims, not only the target's: one daemon can hold several devices, and
  // stopping it would end the other sessions too. An unreadable entry could be one of them.
  const status: unknown = JSON.parse(await cli(['status', '--stale', '--json']));
  if (!isRecord(status) || !isRecord(status.data) || !Array.isArray(status.data.claims))
    throw new Error('agent-device device status returned no claim list.');
  const claims = status.data.claims.map(parseStaleClaim);
  const claim = claims.find((entry) => entry?.deviceKey === deviceKey);
  const targetId = target.udid ?? target.serial;
  if (!claim || claim.classification !== ORPHANED) return false;
  if (targetId && claim.deviceId.toLowerCase() !== targetId.toLowerCase()) return false;
  if (claims.some((entry) => !entry || (entry !== claim && entry.pid === claim.pid))) return false;
  if (!(await pathIsGone(claim.stateDir)) || !(await isOrphanDaemon(claim))) return false;

  console.warn(
    `[agent-device] stopping orphaned daemon ${claim.pid}: it holds ${claim.deviceId} but its state directory ${claim.stateDir} is gone`,
  );
  if (!(await stopDaemon(claim.pid))) return false;
  await cli([
    'release',
    '--platform',
    target.platform,
    target.platform === 'ios' ? '--udid' : '--serial',
    claim.deviceId,
    '--stale',
  ]);
  return true;
}
