// The gateway and node services append stdout and stderr to one log file
// (launchd StandardOutPath, systemd `append:`), and neither rotates it. Both open
// the file with O_APPEND, so the process can cap it in place: archive it to <file>.1,
// then truncate it, and later writes land at the new end.
import { createReadStream, createWriteStream, fstatSync, ftruncateSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
const CHECK_INTERVAL_MS = 60_000;

/** The log the gateway's launchd job writes: <FARMSLOT_HOME>/logs/gateway.log. */
export const gatewayLogPath = (home: string): string => join(home, 'logs', 'gateway.log');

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
  const staged = `${file}.1.partial`;
  try {
    await pipeline(
      createReadStream(file, { start: open.size - maxBytes, end: open.size - 1 }),
      createWriteStream(staged),
    );
    await rename(staged, `${file}.1`);
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    throw error;
  }
  // Lines written while the archive was copied land in neither generation.
  ftruncateSync(fd, 0);
  return true;
}

/**
 * Caps the service log (fd 1, the service's stdout; stderr appends to the same file) now
 * and then every minute. The timer never keeps the process alive, and checks never overlap.
 */
export async function startServiceLogCap(
  file: string,
  fd = 1,
  maxBytes = SERVICE_LOG_MAX_BYTES,
): Promise<void> {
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
      console.error(`[service-log] could not rotate ${file}: ${(error as Error).message}`);
    } finally {
      running = false;
    }
  };
  await check();
  setInterval(() => void check(), CHECK_INTERVAL_MS).unref();
}
