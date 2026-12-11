// The gateway and node services append stdout and stderr to one log file
// (launchd StandardOutPath, systemd `append:`), and neither rotates it. Both open
// the file with O_APPEND, so the process can cap it in place: archive it to <file>.1,
// then truncate it, and later writes land at the new end.
import {
  appendFileSync,
  closeSync,
  createReadStream,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { open as openFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
const CHECK_INTERVAL_MS = 60_000;
let attempts = 0;

/** The log the gateway's launchd job writes: <FARMSLOT_HOME>/logs/gateway.log. */
export const gatewayLogPath = (home: string): string => join(home, 'logs', 'gateway.log');

/** Appends bytes [from, to) of `source` to `target`. */
function appendRange(source: string, target: string, from: number, to: number): void {
  if (to <= from) return;
  const buffer = Buffer.alloc(to - from);
  const input = openSync(source, 'r');
  try {
    appendFileSync(target, buffer.subarray(0, readSync(input, buffer, 0, buffer.length, from)));
  } finally {
    closeSync(input);
  }
}

/**
 * Keeps one previous generation in `<file>.1` once `fd` grows past `maxBytes`.
 * Only the newest `maxBytes` are archived, so a backlog from before the cap costs no
 * more than a normal rotation, and the copy streams off the event loop. The archive is
 * staged beside `<file>.1` and renamed over it, so a failed copy leaves the previous
 * archive and the active log as they were. Only acts when `fd` is `file` itself (same
 * device and inode), so a process run from a terminal or with redirected output is never
 * touched. Resolves whether it capped.
 */
export async function capServiceLog(file: string, fd: number, maxBytes: number): Promise<boolean> {
  const open = fstatSync(fd);
  if (!open.isFile() || open.size <= maxBytes) return false;
  let onDisk;
  try {
    onDisk = statSync(file);
  } catch (error) {
    // No log file at that path: the output goes elsewhere, which is not ours to cap.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (onDisk.dev !== open.dev || onDisk.ino !== open.ino) return false;
  // One name per attempt, created exclusively and no more readable than the log: two
  // services sharing a log (a prod and a dev gateway) never write or remove each
  // other's staged copy.
  attempts += 1;
  const staged = `${file}.1.${process.pid}-${attempts}.partial`;
  const out = await openFile(staged, 'wx', open.mode & 0o777);
  try {
    await pipeline(
      createReadStream(file, { start: open.size - maxBytes, end: open.size - 1 }),
      out.createWriteStream(),
    );
    // Nothing below yields to the event loop, so every line this process wrote during
    // the copy goes into the archive and none can land between it and the truncate.
    const now = fstatSync(fd).size;
    if (now < open.size) {
      // Another service sharing this log rotated it first; its archive stands.
      rmSync(staged);
      return false;
    }
    appendRange(file, staged, open.size, now);
    renameSync(staged, `${file}.1`);
  } catch (error) {
    await rm(staged, { force: true }).catch((cleanupError: unknown) => {
      throw new AggregateError(
        [error, cleanupError],
        `could not archive ${file} or remove ${staged}`,
      );
    });
    throw error;
  }
  ftruncateSync(fd, 0);
  return true;
}

/**
 * Caps the service log (fd 1, the service's stdout; stderr appends to the same file) now
 * and then every minute. The timer never keeps the process alive, and checks never overlap.
 * Resolves, after the first check, to a function that stops the minute checks.
 */
export async function startServiceLogCap(
  file: string,
  fd = 1,
  maxBytes = SERVICE_LOG_MAX_BYTES,
): Promise<() => void> {
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      if (await capServiceLog(file, fd, maxBytes))
        console.log(`[service-log] ${file} passed ${maxBytes} bytes; previous kept in ${file}.1`);
    } catch (error) {
      // Rotation is upkeep: a full disk or an unwritable archive must not stop the service.
      // The active log and the previous archive are untouched, and the next check retries.
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[service-log] could not rotate ${file}: ${reason}`);
    } finally {
      running = false;
    }
  };
  await check();
  const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
