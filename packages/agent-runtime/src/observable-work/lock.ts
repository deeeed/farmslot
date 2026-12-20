import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';

import { errnoOf, invalid, ioFailure, ObservableWorkError } from './errors.js';

// A real kernel flock held by this process's own descriptor, so it ends with close() or with the
// process and never needs stealing. Node opens every descriptor close-on-exec: no child inherits it.
//
// Darwin takes the lock inside open(2) with O_EXLOCK. Elsewhere Node has no flock call, so a
// short-lived helper locks the descriptor it is handed. flock belongs to the open file description,
// which both share, so the lock stays with this process after the helper exits.

const O_EXLOCK = 0x20;
const BUSY_STATUS = 75;
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

const HELPERS: readonly { command: string; args: readonly string[]; busy: number }[] = [
  {
    command: 'perl',
    args: [
      '-e',
      `open(my $f, "+<&=", 3) or exit 70; exit 0 if flock($f, 6); exit(($!+0) == 11 || ($!+0) == 35 ? ${BUSY_STATUS} : 71);`,
    ],
    busy: BUSY_STATUS,
  },
  {
    command: 'python3',
    args: [
      '-I',
      '-c',
      `import fcntl,sys\ntry: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(${BUSY_STATUS})`,
    ],
    busy: BUSY_STATUS,
  },
  { command: 'flock', args: ['-x', '-n', '3'], busy: 1 },
];

export type LockStrategy = 'native' | 'helper';

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function helperLock(fd: number): boolean {
  for (const { command, args, busy } of HELPERS) {
    const result = spawnSync(command, args, {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'ignore', 'pipe', fd],
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (errnoOf(result.error) === 'ENOENT') continue;
    if (result.error) throw result.error;
    if (result.status === 0) return true;
    if (result.status === busy) return false;
    throw new Error(`${command} could not lock (exit ${result.status}): ${result.stderr.trim()}`);
  }
  throw new Error('no flock helper found; install perl, python3 or util-linux flock');
}

/** The locked descriptor, or null while another holder has it. */
function tryLock(file: string, strategy: LockStrategy): number | null {
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  if (strategy === 'native') {
    try {
      return openSync(file, flags | O_EXLOCK);
    } catch (error) {
      if (errnoOf(error) === 'EAGAIN') return null;
      throw error;
    }
  }
  const fd = openSync(file, flags);
  let locked = false;
  try {
    locked = helperLock(fd);
    return locked ? fd : null;
  } finally {
    if (!locked) closeSync(fd);
  }
}

function acquire(file: string, timeoutMs: number, strategy: LockStrategy): number {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd: number | null;
    try {
      fd = tryLock(file, strategy);
    } catch (error) {
      const code = errnoOf(error);
      if (code === 'ENOENT') throw invalid(`No lock at ${file}: the unit does not exist`);
      if (code === 'ELOOP') throw invalid(`${file} is a symbolic link`);
      throw ioFailure(`Cannot lock ${file}`, error);
    }
    if (fd !== null) return fd;
    if (Date.now() >= deadline)
      throw new ObservableWorkError('busy', `Another writer holds ${file}; nothing was written`);
    pause(5 + Math.random() * 10);
  }
}

/** Run `action` while holding the exclusive lock on an existing lock file. */
export function withFileLock<T>(
  file: string,
  action: () => T,
  options: { timeoutMs?: number; strategy?: LockStrategy } = {},
): T {
  const darwin = process.platform === 'darwin';
  const strategy = options.strategy ?? (darwin ? 'native' : 'helper');
  // Elsewhere 0x20 is another flag or none, and the open would succeed without any lock.
  if (strategy === 'native' && !darwin)
    throw invalid('the native lock strategy works only on macOS; use the helper');
  const fd = acquire(file, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS, strategy);
  try {
    const held = fstatSync(fd);
    const named = lstatSync(file);
    // A replaced lock file would let a second writer hold "the" lock at the same time.
    if (!held.isFile() || held.ino !== named.ino || held.dev !== named.dev)
      throw invalid(`${file} is not the unit's stable lock file`);
    return action();
  } finally {
    closeSync(fd);
  }
}
