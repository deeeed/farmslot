import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { errnoOf, invalid, ioFailure, ObservableWorkError } from './errors.js';

// The durable file operations of Observable Work Spec v1 §3.2, shared by units and projections.

/** The two steps a crash can separate; tests replace them to stop on either side. */
export interface PublishIo {
  rename(from: string, to: string): void;
  syncDirectory(directory: string): void;
}

export function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const REAL_IO: PublishIo = { rename: renameSync, syncDirectory };

function discard(temporary: string): void {
  try {
    unlinkSync(temporary);
  } catch (error) {
    // Readers ignore temporary files, so a leftover is harmless; the write error is the one to report.
    if (errnoOf(error) === undefined) throw error;
  }
}

/** Publish whole bytes over `directory/name`: unique temp, fsync, rename, directory fsync. */
export function publishFile(
  directory: string,
  name: string,
  bytes: Uint8Array,
  io: Partial<PublishIo> = {},
): void {
  const { rename, syncDirectory: sync } = { ...REAL_IO, ...io };
  const target = path.join(directory, name);
  const temporary = path.join(directory, `${name}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    discard(temporary);
    throw ioFailure(`Cannot write ${target}`, error);
  }
  try {
    rename(temporary, target);
    sync(directory);
  } catch (error) {
    throw ioFailure(`The write to ${target} may have been published`, error, true);
  }
}

/** Create a directory and its missing parents, and make each new entry durable. */
export function ensureDirectory(directory: string): void {
  const first = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  for (let created = directory; ; created = path.dirname(created)) {
    syncDirectory(path.dirname(created));
    if (created === first || path.dirname(created) === created) return;
  }
}

/** Create the stable lock file of a new directory. It is never replaced or unlinked. */
export function createLockFile(file: string): void {
  closeSync(openSync(file, 'wx', 0o600));
}

/** Darwin: refuse a symbolic link in any component of the path, inside open(2) itself. */
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * Open `directory/name` through the one directory that name stands for now. Node has no openat, so
 * Darwin opens a resolved path that may hold no link at all, and Linux opens through the pinned
 * directory descriptor. Swapping the directory for a link meanwhile cannot redirect either.
 */
function openPinned(directory: string, name: string): number {
  // The parent is the reader's own trusted location and may itself be reached through a link.
  const resolved = path.join(realpathSync(path.dirname(directory)), path.basename(directory));
  const flags = constants.O_RDONLY | constants.O_NONBLOCK;
  if (process.platform === 'darwin')
    return openSync(path.join(resolved, name), flags | O_NOFOLLOW_ANY);
  const pinned = openSync(
    resolved,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    return openSync(`/proc/self/fd/${pinned}/${name}`, flags | constants.O_NOFOLLOW);
  } finally {
    closeSync(pinned);
  }
}

/**
 * Read a regular file of at most `limit` bytes without following a link at its name or at its
 * directory's, and without waiting on a pipe. Returns null when it does not exist. Errors call the
 * file `label`, so a caller whose messages travel can keep the local path out of them.
 */
export function readRegularFile(
  directory: string,
  name: string,
  limit: number,
  label = path.join(directory, name),
): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openPinned(directory, name);
    if (!fstatSync(fd).isFile()) throw invalid(`${label} is not a regular file`);
    return readUpTo(fd, label, limit);
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'ENOENT') return null;
    // Linux reports a link where a directory was required as ENOTDIR.
    if (code === 'ELOOP' || code === 'ENOTDIR')
      throw invalid(`${label} is reached through a symbolic link or a non-directory`);
    if (code === undefined || error instanceof ObservableWorkError)
      throw ioFailure(`Cannot read ${label}`, error);
    // The code alone: Node's message repeats the absolute path.
    throw new ObservableWorkError('io', `Cannot read ${label}: ${code}`, {}, false, {
      cause: error,
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Read a file a person named. Its folder may be reached through a link; the file may not be one. */
export function readNamedFile(file: string, limit: number): Buffer {
  let directory: string;
  try {
    directory = realpathSync(path.dirname(path.resolve(file)));
  } catch (error) {
    throw invalid(`${file} cannot be read: ${errnoOf(error) ?? String(error)}`);
  }
  const bytes = readRegularFile(directory, path.basename(file), limit, file);
  if (!bytes) throw invalid(`${file} does not exist`);
  return bytes;
}

function readUpTo(fd: number, file: string, limit: number): Buffer {
  const size = fstatSync(fd).size;
  if (size > limit) throw invalid(`${file} is larger than ${limit} bytes`);
  // One byte more than the file's size notices a file that grew after the check.
  const buffer = Buffer.alloc(size + 1);
  let length = 0;
  while (length < buffer.length) {
    const read = readSync(fd, buffer, length, buffer.length - length, null);
    if (read === 0) return buffer.subarray(0, length);
    length += read;
  }
  throw invalid(`${file} changed while it was read`);
}
