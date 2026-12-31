// lease-file.ts: which node process holds this Mac's screen, on disk so a crash can be cleaned up.
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { computerUseRuntimeDir, type NodeComputerUseLease } from '@farmslot/protocol';

import { isSameProcess, type ProcessIdentity, processIdentity } from './host.js';

export interface LeaseRecord extends NodeComputerUseLease {
  /** The node service that started the driver. */
  owner: ProcessIdentity;
  driver?: ProcessIdentity;
  /** Apps this lease launched. An app that was already open is never listed. */
  apps: ProcessIdentity[];
  /** Apps that opened during a launch the driver did not live to report: maybe a person's. */
  unsure?: ProcessIdentity[];
}

/**
 * The per-user directory shared by every node service on this Mac: one screen, one lease.
 * It sits at a fixed path so a second node service meets the same lease file.
 */
export async function openRuntimeDir(): Promise<string> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('computer use needs a POSIX user');
  const directory = computerUseRuntimeDir(uid);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o077) !== 0)
    throw new Error(`${directory} is not a private directory of this user`);
  return directory;
}

const leasePath = (directory: string) => path.join(directory, 'lease.json');

/** `O_EXLOCK` of macOS: open(2) takes the kernel lock, and closing or dying gives it back. */
const O_EXLOCK = 0x20;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 50;

/**
 * Run `work` while no other node service, nor the locked-screen test, may clean up or claim.
 * Without it one of them could take a stale record for its own turn and delete a newer lease.
 */
export async function withMacLock<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const file = await open(path.join(directory, 'claim.lock'), flags, 0o600).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EAGAIN') throw error;
        return null;
      },
    );
    if (file) {
      try {
        return await work();
      } finally {
        await file.close();
      }
    }
    if (Date.now() > deadline)
      throw new Error('another node service on this Mac is busy with the screen');
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

export async function readLease(directory: string): Promise<LeaseRecord | null> {
  try {
    return JSON.parse(await readFile(leasePath(directory), 'utf8')) as LeaseRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Take the Mac. Fails with EEXIST when a lease file is already there. */
export async function claimLease(directory: string, record: LeaseRecord): Promise<void> {
  await writeFile(leasePath(directory), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
}

/** Save changes to a lease that still stands; one that was ended meanwhile is never written back. */
export const updateLease = (directory: string, record: LeaseRecord): Promise<void> =>
  withMacLock(directory, async () => {
    if ((await readLease(directory))?.leaseId !== record.leaseId)
      throw new Error(`lease ${record.leaseId} was ended`);
    const next = `${leasePath(directory)}.next`;
    await writeFile(next, JSON.stringify(record), { mode: 0o600 });
    await rename(next, leasePath(directory));
  });

export async function dropLease(directory: string): Promise<void> {
  await rm(leasePath(directory), { force: true });
}

/** Whether the node service that wrote the record is still running. */
export async function ownerAlive(record: LeaseRecord): Promise<boolean> {
  return isSameProcess(record.owner);
}

export async function thisProcess(): Promise<ProcessIdentity> {
  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error('this process is not listed by ps');
  return identity;
}
