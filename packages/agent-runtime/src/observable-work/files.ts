import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { errnoOf, invalid, ioFailure } from './errors.js';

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

/**
 * Read a regular file of at most `limit` bytes without following a link at its name or at its
 * directory's. Returns null when it does not exist.
 */
export function readRegularFile(directory: string, name: string, limit: number): Buffer | null {
  const file = path.join(directory, name);
  let fd: number | undefined;
  try {
    const before = lstatSync(directory);
    if (!before.isDirectory()) throw invalid(`${directory} is not a directory`);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const after = lstatSync(directory);
    if (!after.isDirectory() || after.ino !== before.ino || after.dev !== before.dev)
      throw invalid(`${directory} changed while it was read`);
    if (!fstatSync(fd).isFile()) throw invalid(`${file} is not a regular file`);
    return readUpTo(fd, file, limit);
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw invalid(`${file} is a symbolic link`);
    throw ioFailure(`Cannot read ${file}`, error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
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
