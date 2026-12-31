// teardown.ts: end a lease on this Mac, whichever node service started it.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { COMPUTER_USE_BROKER_SOCKET } from '@farmslot/protocol';

import { driverPaths, removeDriverFiles, runningDrivers, stopDriver } from './driver.js';
import { endProcess, type ProcessIdentity } from './host.js';
import { dropLease, type LeaseRecord } from './lease-file.js';

export const APP_EXIT_GRACE_MS = 2_000;

/**
 * Stop every driver and launched app, then forget the lease. Null once nothing is left;
 * otherwise what is still running, with the lease kept so that a later try finds it.
 */
export async function endLease(
  directory: string,
  record: Pick<LeaseRecord, 'apps'>,
): Promise<string | null> {
  const paths = driverPaths(directory);
  const survivors: ProcessIdentity[] = [];
  for (const driver of await runningDrivers(paths))
    if (!(await stopDriver(driver, paths))) survivors.push(driver);
  for (const app of record.apps)
    if (!(await endProcess(app, APP_EXIT_GRACE_MS))) survivors.push(app);
  if (survivors.length) {
    const names = survivors.map((entry) => `${path.basename(entry.executable)} (${entry.pid})`);
    return `Still running after teardown: ${names.join(', ')}.`;
  }
  await rm(path.join(directory, COMPUTER_USE_BROKER_SOCKET), { force: true });
  await removeDriverFiles(paths);
  await dropLease(directory);
  return null;
}
