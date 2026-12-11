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
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open as openFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
const CHECK_INTERVAL_MS = 60_000;
let attempts = 0;

/** The log the gateway's launchd job writes: <FARMSLOT_HOME>/logs/gateway.log. */
export const gatewayLogPath = (home: string): string => join(home, 'logs', 'gateway.log');

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: the owner exited. EPERM: a live process owns the pid.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes `lock` for this process. The pid is written before the lock appears (link), so a
 * reader always sees its owner. False while another live process holds it.
 */
function takeRotationLock(lock: string): boolean {
  const claim = `${lock}.${process.pid}-${attempts}`;
  writeFileSync(claim, `${process.pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        linkSync(claim, lock);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      let owner: number;
      try {
        owner = Number.parseInt(readFileSync(lock, 'utf8'), 10);
      } catch (error) {
        // Released between the link and the read: try again.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (processIsAlive(owner)) return false;
      // Its owner stopped mid-rotation; the lock is abandoned.
      rmSync(lock, { force: true });
    }
    return false;
  } finally {
    rmSync(claim, { force: true });
  }
}

/** Appends bytes [from, to) of the open file `input` to `target`. */
function appendRange(input: number, target: string, from: number, to: number): void {
  if (to <= from) return;
  const buffer = Buffer.alloc(to - from);
  appendFileSync(target, buffer.subarray(0, readSync(input, buffer, 0, buffer.length, from)));
}

/** Archives the newest `maxBytes` of `input` (the open log) and truncates `fd`. */
async function rotate(
  file: string,
  fd: number,
  input: number,
  maxBytes: number,
  mode: number,
): Promise<boolean> {
  const size = fstatSync(fd).size;
  // Another service sharing this log rotated it while this one waited for the lock.
  if (size <= maxBytes) return false;
  // Only the lock holder stages, so any staged copy left now belongs to a stopped rotation.
  const prefix = `${basename(file)}.1.`;
  for (const name of readdirSync(dirname(file)))
    if (name.startsWith(prefix) && name.endsWith('.partial'))
      rmSync(join(dirname(file), name), { force: true });
  attempts += 1;
  const staged = `${file}.1.${process.pid}-${attempts}.partial`;
  // Created exclusively, no more readable than the log it copies.
  const out = await openFile(staged, 'wx', mode & 0o777);
  try {
    await pipeline(
      createReadStream(file, {
        fd: input,
        start: size - maxBytes,
        end: size - 1,
        autoClose: false,
      }),
      out.createWriteStream(),
    );
    // Nothing below yields to the event loop: every line this process wrote during the
    // copy goes into the archive. A write from another process sharing the log that lands
    // between this size check and the truncate is lost; copy-and-truncate cannot close
    // that window without the supervisor.
    const now = fstatSync(fd).size;
    if (now < size || now - size > Math.max(64 * 1024, maxBytes / 10)) {
      // Truncated by someone else, or more output during the copy than one synchronous
      // step should carry: keep the log whole and try again at the next check.
      rmSync(staged);
      return false;
    }
    appendRange(input, staged, size, now);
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
 * Keeps one previous generation in `<file>.1` once `fd` grows past `maxBytes`: the newest
 * `maxBytes`, plus what was written during the copy (at most a tenth more). The copy
 * streams off the event loop into a staged file that is renamed over `<file>.1`, so a
 * failed copy leaves the previous archive and the active log as they were. Services
 * sharing one log take turns through `<file>.1.lock`. Only acts when `fd` is `file` itself
 * (same device and inode, read through that one verified handle), so a process run from a
 * terminal or with redirected output is never touched. Resolves whether it capped.
 */
export async function capServiceLog(file: string, fd: number, maxBytes: number): Promise<boolean> {
  const open = fstatSync(fd);
  if (!open.isFile() || open.size <= maxBytes) return false;
  let input: number;
  try {
    input = openSync(file, 'r');
  } catch (error) {
    // No log file at that path: the output goes elsewhere, which is not ours to cap.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    const onDisk = fstatSync(input);
    if (onDisk.dev !== open.dev || onDisk.ino !== open.ino) return false;
    const lock = `${file}.1.lock`;
    if (!takeRotationLock(lock)) return false;
    try {
      return await rotate(file, fd, input, maxBytes, open.mode);
    } finally {
      rmSync(lock, { force: true });
    }
  } finally {
    closeSync(input);
  }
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
