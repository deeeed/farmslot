import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { RUNTIME_VERSION } from '../version.js';

import type { TaskExecutionProvenance } from './execution-provenance.js';
import { taskInputDigests, taskInstallationDigests } from './pin.js';

/** Bump when the fingerprint changes meaning. */
const RECORD_FORMAT = 1;
const SECOND_NS = 1_000_000_000n;

/**
 * Written empty with the pin and then overwritten in place, so recording changes no directory
 * of the pin. It goes with the pin. The sharing pass (task-pins.cjs) leaves it alone.
 */
const PIN_RECORD = '.content-check';

/** Put a finished pin in place with an empty record. */
export function installPin(staging: string, pin: string): void {
  fs.writeFileSync(path.join(staging, PIN_RECORD), '', { mode: 0o600, flag: 'wx' });
  fs.renameSync(staging, pin);
}

/**
 * Everything lstat reports about every entry of a pin but the record itself. An unprivileged
 * process can restore a file's size and mtime after changing it, but not its ctime.
 */
function pinFingerprint(pin: string): { digest: string; newestChange: bigint } {
  const record = path.join(pin, PIN_RECORD);
  const hash = createHash('sha256').update(`${RECORD_FORMAT}\0${RUNTIME_VERSION}\0`);
  let newestChange = 0n;
  const walk = (file: string): void => {
    if (file === record) return;
    const stat = fs.lstatSync(file, { bigint: true });
    const target = stat.isSymbolicLink() ? fs.readlinkSync(file) : '';
    if (stat.ctimeNs > newestChange) newestChange = stat.ctimeNs;
    hash.update(
      `${file}\0${target}\0${stat.dev}\0${stat.ino}\0${stat.mode}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0`,
    );
    if (stat.isDirectory())
      for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name));
  };
  walk(pin);
  return { digest: hash.digest('hex'), newestChange };
}

/**
 * The record only saves time. Where the filesystem refuses a step (a read-only or full store, a
 * sandboxed worker, an entry gone meanwhile) the caller takes the full content check instead.
 */
function ifStoreAllows<T>(step: () => T): T | undefined {
  try {
    return step();
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
    return undefined;
  }
}

function withRecord<T>(pin: string, use: (fd: number) => T): T {
  const fd = fs.openSync(path.join(pin, PIN_RECORD), fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  try {
    return use(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The store filesystem's own time, or undefined where a restored mtime also restores ctime
 * (no independent change time), so that no later change could be told from the record.
 */
function storeChangeTime(pin: string): bigint | undefined {
  return withRecord(pin, (fd) => {
    fs.futimesSync(fd, 1_000_000_000, 1_000_000_000);
    const { ctimeNs, mtimeNs } = fs.fstatSync(fd, { bigint: true });
    return ctimeNs - mtimeNs > SECOND_NS ? ctimeNs : undefined;
  });
}

export interface ContentCheckReuse {
  /** Accept the pin's last content check while nothing in the pin has changed since. */
  reuseContentCheck?: boolean;
  /** Called when the verification passed on that earlier check, so read no pinned tree. */
  onContentCheckReused?: () => void;
}

interface PinRecord {
  /** Nothing in the pin has changed since the content check it records. */
  unchanged: boolean;
  /** Call once every check of the task has passed: records this one, or reports the reuse. */
  accept(): void;
}

/**
 * Give the pin a private, empty record where it has none. A gateway older than the record shares
 * it like any other file, read-only and linked to other pins, and never visits that pin again.
 */
function ensurePrivateRecord(pin: string): void {
  const record = path.join(pin, PIN_RECORD);
  const stat = fs.lstatSync(record, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink === 1 && (stat.mode & 0o600) === 0o600) return;
  fs.rmSync(record, { force: true });
  fs.writeFileSync(record, '', { mode: 0o600, flag: 'wx' });
}

/** Compare a pin with its record, before any of its content is read, so a later write shows. */
function readPinRecord(pin: string, onReused?: () => void): PinRecord {
  ifStoreAllows(() => ensurePrivateRecord(pin));
  const now = ifStoreAllows(() => storeChangeTime(pin));
  const recorded = ifStoreAllows(() => fs.readFileSync(path.join(pin, PIN_RECORD), 'utf8'));
  const current = recorded === undefined ? undefined : ifStoreAllows(() => pinFingerprint(pin));
  const unchanged = current !== undefined && current.digest === recorded;
  return {
    unchanged,
    accept() {
      if (unchanged) onReused?.();
      if (unchanged || !current || now === undefined) return;
      // A write in the same clock tick as an entry's last change would leave its ctime equal.
      // Record only once every entry is older than a tick: up to 2 s where times are whole seconds.
      const tick = now % SECOND_NS === 0n ? 2n * SECOND_NS : SECOND_NS / 10n;
      if (now - current.newestChange <= tick) return;
      // A crash midway leaves a shorter text, which matches nothing.
      ifStoreAllows(() =>
        withRecord(pin, (fd) => {
          fs.ftruncateSync(fd);
          fs.writeSync(fd, current.digest, 0);
        }),
      );
    },
  };
}

/**
 * Compare every retained tree with its receipt digest: the first changed input's path, or
 * `package`. With `reuseContentCheck`, trees inside a pin that is unchanged since its record are not read,
 * and `record.accept()` keeps this check for the next mark. `installation` is a scripted task's
 * linked CLI, whose files are outside the pin and so have no record.
 */
export function checkRetainedTrees(
  pin: string,
  receipt: TaskExecutionProvenance,
  installation: string | undefined,
  { reuseContentCheck, onContentCheckReused }: ContentCheckReuse,
): { changed: string | undefined; record: PinRecord | undefined } {
  const record =
    reuseContentCheck && !installation ? readPinRecord(pin, onContentCheckReused) : undefined;
  // The entry itself must live in the pin, not only what a link there points to.
  const covered = (file: string): boolean =>
    record?.unchanged === true &&
    `${fs.realpathSync(path.dirname(file))}${path.sep}`.startsWith(`${pin}${path.sep}`);
  const { packageRoot } = receipt.source;
  const trees = [
    ...receipt.retainedInputs.map((input, index) => ({
      name: input.path,
      path: installation && index === 0 ? installation : input.path,
      sha256: input.sha256,
    })),
    {
      name: 'package',
      path: installation ? fs.realpathSync(packageRoot) : packageRoot,
      sha256: receipt.packageTreeSha256,
    },
  ].filter((tree) => !covered(tree.path));
  const digests = (installation ? taskInstallationDigests : taskInputDigests)(
    trees.map((tree) => tree.path),
  );
  return { changed: trees.find((tree, index) => digests[index] !== tree.sha256)?.name, record };
}
