// launched-apps.ts: the apps one lease opened, kept on its record so that teardown ends them all.
import { setTimeout as sleep } from 'node:timers/promises';

import type { ResolvedApps } from './apps.js';
import { driverPaths, type DriverReply, stopDriver } from './driver.js';
import { appPids, endProcess, processIdentity } from './host.js';
import { type LeaseRecord, openRuntimeDir, updateLease } from './lease-file.js';
import { APP_EXIT_GRACE_MS } from './teardown.js';

interface AppLease {
  record: LeaseRecord;
  apps: ResolvedApps;
}

/** How long a teardown lets an app launch finish before it stops the driver under it. */
const LAUNCH_GRACE_MS = 5_000;

/**
 * Wait until every launch is on the lease's record. Without a driver a launch ends at once, so
 * the driver is stopped under one that takes too long. Never call this under the Mac lock, which
 * saving the record needs.
 */
export async function drainAppWork(
  work: ReadonlySet<Promise<unknown>>,
  directory: string,
  { driver }: LeaseRecord,
): Promise<void> {
  const settled = Promise.allSettled(work).then(() => true);
  if (await Promise.race([settled, sleep(LAUNCH_GRACE_MS, false, { ref: false })])) return;
  if (driver) await stopDriver(driver, driverPaths(directory), driver);
  await settled;
}

/** Remember an app this lease launched, and refuse a copy that is not this slot's build. */
export async function adoptApp(
  lease: AppLease,
  args: Record<string, unknown>,
  reply: Extract<DriverReply, { ok: true }>,
  before: ReadonlySet<number>,
): Promise<DriverReply> {
  const pid = Number(reply.result.pid);
  const app = Number.isSafeInteger(pid) && pid > 0 ? await processIdentity(pid) : null;
  if (!app)
    return { ok: false, code: 'APP_NOT_RUNNING', message: 'The app exited right after launch.' };
  if (!before.has(pid)) {
    lease.record.apps.push(app);
    await updateLease(await openRuntimeDir(), lease.record);
  }
  const build = lease.apps.builds.get(String(args.bundle_id));
  if (build === undefined || build === app.executable) return reply;
  if (!before.has(pid)) await endApp(lease, pid);
  return {
    ok: false,
    code: 'WRONG_APP_BUILD',
    message: `macOS opened ${app.executable}, not this slot's build ${build}.`,
  };
}

/**
 * The driver died during a launch, so nobody said which process it opened. A person may have
 * opened the same app just then, so these are never ended, only reported until they are gone.
 */
export async function noteUnreported(
  { record }: AppLease,
  bundleId: string,
  before: ReadonlySet<number>,
): Promise<void> {
  for (const pid of await appPids(bundleId)) {
    const app = before.has(pid) ? null : await processIdentity(pid);
    if (app) (record.unsure ??= []).push(app);
  }
  await updateLease(await openRuntimeDir(), record);
}

/** End an app this lease launched. One that was already open belongs to someone else. */
export async function endApp({ record }: AppLease, pid: number): Promise<DriverReply> {
  const app = record.apps.find((entry) => entry.pid === pid);
  if (!app)
    return {
      ok: false,
      code: 'APP_NOT_LAUNCHED_HERE',
      message: `This lease did not launch process ${pid}.`,
    };
  if (!(await endProcess(app, APP_EXIT_GRACE_MS)))
    return { ok: false, code: 'APP_STILL_RUNNING', message: `Process ${pid} did not exit.` };
  record.apps = record.apps.filter((entry) => entry !== app);
  await updateLease(await openRuntimeDir(), record);
  return { ok: true, result: { pid, terminated: true } };
}
