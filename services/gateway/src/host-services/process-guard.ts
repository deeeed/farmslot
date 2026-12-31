// process-guard.ts: follow a detached process group to its end, across timeouts and gateway
// restarts. Shared by the pack `auto_update` hook and by project imports and updates.
import { type ChildProcess, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const reqCjs = createRequire(import.meta.url);
const { stripSecrets } = reqCjs(
  path.join(
    path.dirname(reqCjs.resolve('@farmslot/agent-runtime/scripts/native-worker-env.cjs')),
    'secret-env.cjs',
  ),
) as { stripSecrets: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };
const EXTRA_SECRETS =
  'FARMSLOT_TOKEN,FARMSLOT_NODE_SECRET,FARMSLOT_ADMIN_TOKEN,FARMSLOT_API_TOKEN'.split(',');

/** The gateway's environment without its credentials, for code that comes from a pack. */
export function packChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv = stripSecrets({ ...env });
  for (const key of EXTRA_SECRETS) delete childEnv[key];
  return childEnv;
}

export function writeAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function signalGroup(pgid: number, sig: NodeJS.Signals | 0): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, sig);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (sig === 0) return code === 'EPERM';
    if (code !== 'ESRCH') console.warn(`[process-guard] ${sig} -${pgid}: ${String(err)}`);
    return false;
  }
}

/** When a process started, or undefined once it is gone. With its pid this names one process. */
export function processStartedAt(pid: number): string | undefined {
  try {
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf-8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    return started ? new Date(`${started} UTC`).toISOString() : undefined;
  } catch (error) {
    // `ps` exits 1 when no process has this pid; anything else is a real failure.
    if (error instanceof Error && 'status' in error && error.status === 1) return undefined;
    throw error;
  }
}

/** Linux derives the start time from the boot time, so two reads can differ by a second. */
const SAME_START_MS = 2_000;

export interface GroupExit {
  /** Null when the group ended without this process seeing its exit code. */
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export interface GuardTiming {
  /** How often to look for a group whose exit this process cannot observe. */
  watchMs?: number;
  /** How long a group may take to stop after SIGTERM. */
  killGraceMs?: number;
}

const EXIT_POLL_MS = 40;

/** Calls `onExit` once, when no process of the group is left. */
export class ProcessGroupGuard {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly watchMs: number;
  private readonly killGraceMs: number;
  private terminating = false;

  constructor(
    readonly pgid: number,
    private readonly onExit: (exit: GroupExit) => void,
    { watchMs = 2_000, killGraceMs = 1_500 }: GuardTiming = {},
  ) {
    this.watchMs = watchMs;
    this.killGraceMs = killGraceMs;
  }

  /** Follow a child this process started detached. */
  follow(child: ChildProcess, timeoutMs: number): void {
    child.unref();
    this.after(timeoutMs, () => this.terminate());
    const done = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!this.terminating) this.awaitGone({ code, signal, timedOut: false });
    };
    child.once('exit', done);
    child.once('error', () => done(1, null));
  }

  /**
   * Follow a group an earlier gateway process started. Its id may name an unrelated group by now,
   * so `startedAt` of its first process decides: another start time means ours has ended, and a
   * group whose first process is gone is waited for but never signalled. A record without one was
   * written by an older gateway.
   */
  adopt(deadlineMs: number, now: () => number = Date.now, startedAt?: string): void {
    const seen = startedAt === undefined ? undefined : processStartedAt(this.pgid);
    if (
      startedAt !== undefined &&
      seen !== undefined &&
      Math.abs(Date.parse(seen) - Date.parse(startedAt)) > SAME_START_MS
    )
      return this.finish({ code: null, signal: null, timedOut: false });
    this.watchAdopted(deadlineMs, now, startedAt === undefined || seen !== undefined);
  }

  private watchAdopted(deadlineMs: number, now: () => number, ours: boolean): void {
    if (!signalGroup(this.pgid, 0))
      return this.finish({ code: null, signal: null, timedOut: false });
    if (Number.isFinite(deadlineMs) && now() >= deadlineMs)
      return ours ? this.terminate() : this.finish({ code: null, signal: null, timedOut: true });
    this.after(this.watchMs, () => this.watchAdopted(deadlineMs, now, ours));
  }

  terminate(): void {
    if (this.terminating) return;
    this.dispose();
    this.terminating = true;
    signalGroup(this.pgid, 'SIGTERM');
    this.after(this.killGraceMs, () => void signalGroup(this.pgid, 'SIGKILL'));
    this.awaitGone({ code: null, signal: 'SIGTERM', timedOut: true });
  }

  /** Stop watching. The group keeps running; a later gateway process adopts it. */
  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private awaitGone(exit: GroupExit): void {
    if (!signalGroup(this.pgid, 0)) return this.finish(exit);
    this.after(Math.min(this.watchMs, EXIT_POLL_MS), () => this.awaitGone(exit));
  }

  private finish(exit: GroupExit): void {
    this.dispose();
    this.onExit(exit);
  }

  private after(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    timer.unref();
    this.timers.add(timer);
  }
}
