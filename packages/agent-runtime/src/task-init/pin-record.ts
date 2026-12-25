import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { RUNTIME_VERSION } from '../version.js';

import {
  taskInputDigests,
  type TaskInputEntry,
  taskInstallationDigests,
  walkTaskInputs,
} from './pin.js';

/** Bump when the walk, the digest or the fingerprint changes meaning. */
const RECORD_FORMAT = 1;
const SECOND_NS = 1_000_000_000n;

/** Store bookkeeping beside the pins, never inside one. Retention drops it with the pin. */
const recordDir = (pin: string): string =>
  path.join(path.dirname(pin), '.verified', path.basename(pin));
const recordFile = (pin: string): string => path.join(recordDir(pin), 'content');

/**
 * Everything lstat can say about a pin's retained trees. An unprivileged process can restore a
 * file's size and mtime after changing it, but not its ctime.
 */
function pinFingerprint(pin: string, authority: string) {
  const hash = createHash('sha256').update(
    `${RECORD_FORMAT}\0${RUNTIME_VERSION}\0${pin}\0${authority}\0`,
  );
  let newestChange = 0n;
  return {
    add({ file, stat, target = '' }: TaskInputEntry): void {
      if (stat.ctimeNs > newestChange) newestChange = stat.ctimeNs;
      hash.update(
        `${file}\0${target}\0${stat.dev}\0${stat.ino}\0${stat.mode}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0`,
      );
    },
    newestChange: () => newestChange,
    digest: () => hash.digest('hex'),
  };
}

/**
 * The record only saves time. When it cannot be read or written (a read-only or full store, a
 * sandboxed worker, a pin removed meanwhile) the caller has or takes the full content check.
 */
function ifStoreAllows<T>(step: () => T): T | undefined {
  try {
    return step();
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
    return undefined;
  }
}

/**
 * The store filesystem's own time, or undefined where a restored mtime also restores ctime
 * (no independent change time), so that no later change could be told from the record.
 */
function storeChangeTime(pin: string): bigint | undefined {
  const probe = path.join(recordDir(pin), randomUUID());
  fs.mkdirSync(path.dirname(probe), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(probe, '', { flag: 'wx' });
    fs.utimesSync(probe, 1_000_000_000, 1_000_000_000);
    const { ctimeNs, mtimeNs } = fs.lstatSync(probe, { bigint: true });
    return ctimeNs - mtimeNs > SECOND_NS ? ctimeNs : undefined;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

function writeRecord(pin: string, fingerprint: string): void {
  const staged = path.join(recordDir(pin), randomUUID());
  try {
    fs.writeFileSync(staged, fingerprint, { flag: 'wx', mode: 0o600 });
    fs.renameSync(staged, recordFile(pin));
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

export interface PinnedRoot {
  path: string;
  sha256: string;
}

/**
 * The first retained root whose content differs from its receipt digest. A full check that
 * passes records the pin's fingerprint; `reuse` accepts that record instead of reading every
 * file again, and only while nothing lstat reports about the pin has changed since. Roots
 * outside the pin (the task's own selection) are always read.
 */
export function findChangedRoot(
  pin: string,
  authority: string,
  roots: readonly PinnedRoot[],
  reuse: boolean,
): PinnedRoot | undefined {
  const isPinned = (root: PinnedRoot): boolean =>
    fs.realpathSync(root.path).startsWith(`${pin}${path.sep}`);
  const pinned = roots.filter(isPinned);
  const outside = roots.filter((root) => !pinned.includes(root));
  const pinnedPaths = pinned.map((root) => root.path);
  const changed = new Set<PinnedRoot>();
  const compare = (group: readonly PinnedRoot[], digests: readonly string[]): void =>
    group.forEach((root, index) => {
      if (digests[index] !== root.sha256) changed.add(root);
    });
  compare(outside, taskInputDigests(outside.map((root) => root.path)));

  const recorded = reuse
    ? ifStoreAllows(() => fs.readFileSync(recordFile(pin), 'utf8'))
    : undefined;
  if (recorded !== undefined) {
    const current = pinFingerprint(pin, authority);
    walkTaskInputs(pinnedPaths, (entry) => current.add(entry));
    if (current.digest() === recorded) return roots.find((root) => changed.has(root));
  }

  const now = ifStoreAllows(() => storeChangeTime(pin));
  const verified = pinFingerprint(pin, authority);
  // Each entry is fingerprinted before its bytes are read, so a later write always shows.
  compare(
    pinned,
    taskInputDigests(pinnedPaths, undefined, (entry) => verified.add(entry)),
  );
  if (now !== undefined && !pinned.some((root) => changed.has(root))) {
    // A write in the same clock tick as an entry's last change would leave its ctime equal.
    // Record only once every entry is older than a tick: up to 2 s where times are whole seconds.
    const tick = now % SECOND_NS === 0n ? 2n * SECOND_NS : SECOND_NS / 10n;
    if (now - verified.newestChange() > tick)
      ifStoreAllows(() => writeRecord(pin, verified.digest()));
  }
  return roots.find((root) => changed.has(root));
}

/** The same check for a scripted task, which links its installation and keeps no record. */
export function findChangedInstallation(roots: readonly PinnedRoot[]): PinnedRoot | undefined {
  // The CLI comes first and its package last; both are named through the pin's link.
  const linked = new Set([roots[0], roots.at(-1)]);
  const digests = taskInstallationDigests(
    roots.map((root) => (linked.has(root) ? fs.realpathSync(root.path) : root.path)),
  );
  return roots.find((root, index) => digests[index] !== root.sha256);
}
