// The gateway and node services append stdout and stderr to one log file
// (launchd StandardOutPath, systemd `append:`), and neither rotates it. Both open
// the file with O_APPEND, so the process can cap it in place: archive it to <file>.1,
// then truncate it, and later writes land at the new end.
import {
  closeSync,
  constants,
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
  type Stats,
  statSync,
  writeFileSync,
  writeSync,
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

/** A lock this old is abandoned even if its pid is alive again (reused); a rotation takes seconds. */
const LOCK_ABANDONED_MS = 10 * 60_000;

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
      let age: number;
      try {
        owner = Number.parseInt(readFileSync(lock, 'utf8'), 10);
        age = Date.now() - statSync(lock).mtimeMs;
      } catch (error) {
        // Released between the link and the read: try again.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (processIsAlive(owner) && age < LOCK_ABANDONED_MS) return false;
      // Its owner stopped mid-rotation. Two processes can both remove it and both go on; the
      // sweep in rotate() and the no-create catch-up below let at most one of them publish.
      rmSync(lock, { force: true });
    }
    return false;
  } finally {
    rmSync(claim, { force: true });
  }
}

/** Removes staged copies and lock claims that a stopped rotation left beside the log. */
function sweepAbandoned(file: string): void {
  const directory = dirname(file);
  const staged = `${basename(file)}.1.`;
  const claims = `${staged}lock.`;
  for (const name of readdirSync(directory)) {
    const claimant = name.startsWith(claims)
      ? Number.parseInt(name.slice(claims.length), 10)
      : undefined;
    const abandoned =
      claimant === undefined
        ? name.startsWith(staged) && name.endsWith('.partial')
        : claimant !== process.pid && !processIsAlive(claimant);
    if (abandoned) rmSync(join(directory, name), { force: true });
  }
}

/**
 * Appends bytes [from, to) of the open file `input` to the staged archive. The staged file
 * is never created here: if another rotation swept it, this attempt fails instead of
 * publishing a fragment.
 */
function appendRange(input: number, staged: string, from: number, to: number): void {
  if (to <= from) return;
  const buffer = Buffer.alloc(to - from);
  const length = readSync(input, buffer, 0, buffer.length, from);
  const target = openSync(staged, constants.O_WRONLY | constants.O_APPEND);
  try {
    writeSync(target, buffer, 0, length);
  } finally {
    closeSync(target);
  }
}

const sameFile = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

/** Archives the newest `maxBytes` of the log (`input`, verified as `log`) and truncates `fd`. */
async function rotate(
  file: string,
  fd: number,
  input: number,
  log: Stats,
  maxBytes: number,
): Promise<boolean> {
  const size = fstatSync(fd).size;
  // Another service sharing this log rotated it while this one waited for the lock.
  if (size <= maxBytes) return false;
  // Only the lock holder stages, so anything staged now belongs to a stopped rotation.
  sweepAbandoned(file);
  attempts += 1;
  const staged = `${file}.1.${process.pid}-${attempts}.partial`;
  // Created exclusively, no more readable than the log it copies.
  const out = await openFile(staged, 'wx', log.mode & 0o777);
  try {
    // The copy stream owns its own descriptor (a failed pipeline closes it), checked to be
    // the same file as the log.
    const copy = openSync(file, 'r');
    if (!sameFile(fstatSync(copy), log)) {
      closeSync(copy);
      await out.close();
      rmSync(staged);
      return false;
    }
    await pipeline(
      createReadStream(file, { fd: copy, start: size - maxBytes, end: size - 1 }),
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
 * (same device and inode, checked on every descriptor it reads), so a process run from a
 * terminal or with redirected output is never touched. Resolves whether it capped.
 */
export async function capServiceLog(file: string, fd: number, maxBytes: number): Promise<boolean> {
  const log = fstatSync(fd);
  if (!log.isFile() || log.size <= maxBytes) return false;
  let input: number;
  try {
    input = openSync(file, 'r');
  } catch (error) {
    // No log file at that path: the output goes elsewhere, which is not ours to cap.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    if (!sameFile(fstatSync(input), log)) return false;
    const lock = `${file}.1.lock`;
    if (!takeRotationLock(lock)) return false;
    try {
      return await rotate(file, fd, input, log, maxBytes);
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
