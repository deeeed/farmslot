// The gateway and node services append stdout and stderr to one log file
// (launchd StandardOutPath, systemd `append:`), and neither rotates it. Both open
// the file with O_APPEND, so the process can cap it in place: copy it to <file>.1,
// then truncate it, and later writes land at the new end.
import { copyFileSync, fstatSync, ftruncateSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
const CHECK_INTERVAL_MS = 60_000;

/** The log the gateway's launchd job writes: <FARMSLOT_HOME>/logs/gateway.log. */
export const gatewayLogPath = (home: string): string => join(home, 'logs', 'gateway.log');

/**
 * Keeps one previous generation in `<file>.1` once `fd` grows past `maxBytes`.
 * Only acts when `fd` is `file` itself (same device and inode), so a process run
 * from a terminal or with redirected output is never touched. Returns whether it capped.
 */
export function capServiceLog(file: string, fd: number, maxBytes: number): boolean {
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
  copyFileSync(file, `${file}.1`);
  ftruncateSync(fd, 0);
  return true;
}

/** Caps the service log now and then every minute; the timer never keeps the process alive. */
export function startServiceLogCap(file: string): void {
  const check = () => {
    // fd 1 is the service's stdout; stderr appends to the same file.
    if (capServiceLog(file, 1, SERVICE_LOG_MAX_BYTES))
      console.log(
        `[service-log] ${file} passed ${SERVICE_LOG_MAX_BYTES} bytes; previous kept in ${file}.1`,
      );
  };
  check();
  setInterval(check, CHECK_INTERVAL_MS).unref();
}
