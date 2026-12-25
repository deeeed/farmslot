// One limit for heavy checks (typecheck, test runs, the quality gates) across every
// checkout on this machine, so agents in separate worktrees queue instead of thrashing.
//
// Slot N is the series of files `slot-N.<generation>`; the highest generation owns the
// slot. A slot is free when that owner is no longer running, so a crash frees it and a
// normal exit needs no release. Taking a slot over links the next generation, which
// fails if another process got there first: no live lease is ever deleted or replaced.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import path from 'node:path';

/** How many heavy checks run at once; 0 turns the limit off. */
export const SLOTS_ENV = 'FARMSLOT_HEAVY_SLOTS';
export const DIR_ENV = 'FARMSLOT_HEAVY_DIR';
/** Set for child processes: `<pid>:<start time>` of the ancestor that holds the lease. */
export const LEASE_ENV = 'FARMSLOT_HEAVY_LEASE';
/**
 * One slot per four cores, as each check runs up to four workers. On an 18-core Mac this
 * gives 4: two slots made four typechecks slower (327-348s against 228-248s unlimited),
 * while four slots finished eight in 422s against 542s.
 */
export const DEFAULT_SLOTS = Math.max(2, Math.floor(availableParallelism() / 4));

const POLL_MS = 1000;
const REMIND_MS = 30_000;
/** `ps` reports whole seconds, and Linux can shift them by one when the clock is adjusted. */
const START_TOLERANCE_MS = 2000;

/**
 * Start time of a running process in epoch ms; 0 when `ps` cannot tell (a sandbox may
 * forbid it, or the process just ended); null when it is gone or only waits to be reaped.
 */
export function processStart(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return null;
    // EPERM: it runs under another user.
    if (error.code !== 'EPERM') throw error;
  }
  const ps = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  const [, state, started] = /^\s*(\S+)\s+(.+?)\s*$/.exec(ps.stdout ?? '') ?? [];
  if (state?.startsWith('Z')) return null;
  return Date.parse(`${started} UTC`) || 0;
}

/** Whether the process that recorded `start` still runs, and its PID was not reused. */
function isRunning({ pid, start }) {
  const current = processStart(pid);
  // Unknown (0) counts as running: every caller could read its own start, so the next poll can.
  return current !== null && (current === 0 || Math.abs(current - start) <= START_TOLERANCE_MS);
}

function slotCount(env) {
  const raw = env[SLOTS_ENV];
  if (raw === undefined || raw === '') return DEFAULT_SLOTS;
  const slots = Number(raw);
  if (!Number.isInteger(slots) || slots < 0)
    throw new Error(`${SLOTS_ENV} must be a non-negative integer, got: ${raw}`);
  return slots;
}

function generations(dir, slot) {
  const prefix = `slot-${slot}.`;
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix))
    .map((name) => Number(name.slice(prefix.length)))
    .sort((a, b) => b - a);
}

/** Take `slot` for `own`. Returns null on success, else the running holder. */
function trySlot(dir, slot, own) {
  // Never reused: a crash between link and removal leaves this name on a published lease.
  const staged = path.join(dir, `staged-${randomUUID()}`);
  for (;;) {
    const [latest = 0] = generations(dir, slot);
    const file = (generation) => path.join(dir, `slot-${slot}.${generation}`);
    if (latest > 0) {
      let holder;
      try {
        holder = JSON.parse(readFileSync(file(latest), 'utf8'));
      } catch (error) {
        // Newer owners removed this generation since the listing: look again.
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (isRunning(holder)) return holder;
    }
    const mine = latest + 1;
    // Linking a complete file means no reader ever sees a half-written lease.
    writeFileSync(staged, JSON.stringify({ ...own, since: Date.now() }));
    try {
      linkSync(staged, file(mine));
    } catch (error) {
      // Another process took the slot first: look at the new holder.
      if (error.code === 'EEXIST') continue;
      throw error;
    } finally {
      rmSync(staged, { force: true });
    }
    const now = generations(dir, slot);
    if (now[0] > mine) {
      // A stale listing made us link a generation that had already come and gone.
      rmSync(file(mine), { force: true });
      continue;
    }
    // Keep the previous generation, so a concurrent listing always finds a recent one.
    for (const old of now) if (old < mine - 1) rmSync(file(old), { force: true });
    return null;
  }
}

function describe({ pid, command, cwd, since }) {
  const seconds = Math.max(0, Math.round((Date.now() - since) / 1000));
  return `pid ${pid} (${command}) in ${cwd}, held ${seconds}s`;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Wait for a heavy-check slot, then hold it until this process exits. Child processes
 * inherit the lease through `env`, so a nested check never waits for its own parent.
 * Blocks synchronously: call it before starting children or installing signal handlers.
 * Returns how the call was settled: 'ci', 'off', 'inherited', 'unavailable' or 'held'.
 */
export function acquireHostLease({ env = process.env, log = console.error } = {}) {
  if (env.CI === 'true' || env.GITHUB_ACTIONS === 'true') return 'ci';
  const slots = slotCount(env);
  if (slots === 0) return 'off';
  const [pid, start] = (env[LEASE_ENV] ?? '').split(':').map(Number);
  // A daemon can outlive the check that started it: only a running holder counts.
  if (pid > 0 && start > 0 && isRunning({ pid, start })) return 'inherited';

  const dir = env[DIR_ENV] || path.join(homedir(), '.cache/farmslot/heavy');
  const own = {
    pid: process.pid,
    start: processStart(process.pid),
    command: [path.basename(process.argv[1] ?? 'node'), ...process.argv.slice(2)]
      .join(' ')
      .slice(0, 200),
    cwd: process.cwd(),
  };
  if (!own.start) {
    // Without start times a reused PID could hold a slot forever, so stay out of the queue.
    log('[heavy] no shared limit: ps cannot report process start times here');
    return 'unavailable';
  }
  const started = Date.now();
  let shown = '';
  let shownAt = 0;
  try {
    mkdirSync(dir, { recursive: true });
    for (;;) {
      const holders = [];
      for (let slot = 0; slot < slots; slot += 1) {
        const holder = trySlot(dir, slot, own);
        if (!holder) {
          env[LEASE_ENV] = `${own.pid}:${own.start}`;
          if (shown) log(`[heavy] slot free after ${Math.round((Date.now() - started) / 1000)}s`);
          return 'held';
        }
        holders.push(holder);
      }
      const pids = holders.map((holder) => holder.pid).join();
      if (pids !== shown || Date.now() - shownAt >= REMIND_MS) {
        shown = pids;
        shownAt = Date.now();
        log(
          `[heavy] queued, not hung: ${slots} heavy check(s) already running on this machine ` +
            `(${SLOTS_ENV}=0 skips the queue)\n${holders.map((holder) => `[heavy]   ${describe(holder)}`).join('\n')}`,
        );
      }
      sleep(POLL_MS);
    }
  } catch (error) {
    // A read-only sandbox cannot take part in the queue; its check must still run.
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    log(`[heavy] no shared limit: ${error.message}`);
    return 'unavailable';
  }
}
