// teardown.ts: end a lease on this Mac, whichever node service started it, and take the Mac.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { COMPUTER_USE_BROKER_SOCKET } from '@farmslot/protocol';

import { driverPaths, removeDriverFiles, runningDrivers, stopDriver } from './driver.js';
import { endProcess, isSameProcess, type ProcessIdentity } from './host.js';
import {
  claimLease,
  dropLease,
  type LeaseRecord,
  ownerAlive,
  readLease,
  withMacLock,
} from './lease-file.js';

export const APP_EXIT_GRACE_MS = 2_000;

type Ending = Pick<LeaseRecord, 'apps' | 'driver' | 'unsure'>;

const names = (entries: ProcessIdentity[]) =>
  entries.map((entry) => `${path.basename(entry.executable)} (${entry.pid})`).join(', ');

async function endProcesses(
  drivers: ProcessIdentity[],
  directory: string,
  record: Ending,
): Promise<string | null> {
  const survivors: ProcessIdentity[] = [];
  for (const driver of drivers)
    if (!(await stopDriver(driver, driverPaths(directory), record.driver))) survivors.push(driver);
  for (const app of record.apps)
    if (!(await endProcess(app, APP_EXIT_GRACE_MS))) survivors.push(app);
  if (survivors.length) return `Still running after teardown: ${names(survivors)}.`;
  const unsure: ProcessIdentity[] = [];
  for (const app of record.unsure ?? []) if (await isSameProcess(app)) unsure.push(app);
  return unsure.length
    ? `The driver died while an app opened, so this may be yours: ${names(unsure)}. Quit it, then stop computer use to free this Mac.`
    : null;
}

/**
 * Stop every driver and launched app, then forget the lease. Null once nothing is left;
 * otherwise what is still running, with the lease kept so that a later try finds it.
 */
export async function endLease(directory: string, record: Ending): Promise<string | null> {
  const paths = driverPaths(directory);
  const leftover = await endProcesses(await runningDrivers(paths), directory, record);
  if (leftover) return leftover;
  await rm(path.join(directory, COMPUTER_USE_BROKER_SOCKET), { force: true });
  await removeDriverFiles(paths);
  await dropLease(directory);
  return null;
}

/** End a lease of this service. Files that another service took over since then stay. */
export const endOwnLease = (directory: string, record: LeaseRecord): Promise<string | null> =>
  withMacLock(directory, async () => {
    const current = await readLease(directory);
    return !current || current.leaseId === record.leaseId
      ? endLease(directory, record)
      : endProcesses(record.driver ? [record.driver] : [], directory, record);
  });

export interface StaleCleanup {
  /** A live service holds the Mac; nothing was touched. */
  held: boolean;
  /** What could not be ended, in words. */
  leftover: string | null;
  /** The record of a service that is gone, when there was one. */
  ended?: LeaseRecord;
}

/** End a lease whose owner is gone. The caller holds the Mac lock. */
async function endStale(directory: string): Promise<StaleCleanup> {
  const record = await readLease(directory);
  // The lease file is written before a driver starts, so a driver without one is an orphan.
  if (!record) return { held: false, leftover: await endLease(directory, { apps: [] }) };
  if (record.owner.pid !== process.pid && (await ownerAlive(record)))
    return { held: true, leftover: null };
  return { held: false, leftover: await endLease(directory, record), ended: record };
}

export const clearStaleLease = (directory: string): Promise<StaleCleanup> =>
  withMacLock(directory, () => endStale(directory));

/** Clean up after a dead owner and take the Mac in one step, so no other service gets between. */
export const takeMac = (directory: string, record: LeaseRecord): Promise<StaleCleanup> =>
  withMacLock(directory, async () => {
    const cleanup = await endStale(directory);
    if (!cleanup.held && !cleanup.leftover) await claimLease(directory, record);
    return cleanup;
  });

/** A person's stop when this service holds nothing: end whatever is there, also another's. */
export const endAnyLease = (
  directory: string,
): Promise<{ record: LeaseRecord | null; leftover: string | null } | null> =>
  withMacLock(directory, async () => {
    const record = await readLease(directory);
    const running = (await runningDrivers(driverPaths(directory))).length > 0;
    if (!record && !running) return null;
    return { record, leftover: await endLease(directory, record ?? { apps: [] }) };
  });
