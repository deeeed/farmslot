// onboarding/workspace.ts — workspace layout + state file for installed farmslot workspaces.
//
// A workspace is the directory created by install.sh:
//   <workspace>/farmslot/   — farmslot clone (this repo)
//   <workspace>/repos/      — product repo clones (one per slot)
//   <workspace>/runs/       — run archives
//   <workspace>/state.json  — onboarding state (source, packs, migrations)
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import {
  readWorkspaceState,
  resolveWorkspaceRoot,
  WORKSPACE_STATE_FILE,
} from '@farmslot/slot-config';

import { generatePool, poolFileName, writeJsonAtomic, writePool } from './pool-config.js';
import { commandPath } from './prereqs.js';
import { repoRoot } from './repo-root.js';

export { repoRoot };

export const STATE_SCHEMA_VERSION = 1;

export interface PackState {
  source: string;
  hash: string;
  projects: string[];
  slots: string[];
}

export interface WorkspaceState {
  schema_version: number;
  source: { mode: 'local'; path: string } | { mode: 'git'; url: string };
  machine: string;
  /** Relative to the farmslot clone (pool/myhost.json), or absolute for a home workspace. */
  pool_file: string;
  /** Where install.sh put the farmslot PATH symlink. */
  bin_dir?: string;
  /** Machine-level home (gateway profiles, auth, logs) chosen at install — the
   * persisted value of FARMSLOT_HOME so later commands recover a custom location. */
  home_dir?: string;
  packs: Record<string, PackState>;
  pool_migrations: { applied: string[] };
}

export interface Workspace {
  root: string;
  farmslotDir: string;
  reposDir: string;
  runsDir: string;
  statePath: string;
  /** Where registered project dirs live. */
  projectsDir: string;
  /** Kept in FARMSLOT_HOME by `farmslot init` / `project add`, not laid out by install.sh. */
  homeBacked: boolean;
}

export function workspaceAt(root: string, farmslotDir = join(root, 'farmslot')): Workspace {
  return {
    root,
    farmslotDir,
    reposDir: join(root, 'repos'),
    runsDir: join(root, 'runs'),
    statePath: join(root, WORKSPACE_STATE_FILE),
    projectsDir: join(farmslotDir, 'projects'),
    homeBacked: false,
  };
}

/**
 * A workspace kept in FARMSLOT_HOME for checkouts installed without install.sh. This CLI's
 * checkout supplies the lifecycle scripts; projects and pool are the dirs a gateway started
 * with the same FARMSLOT_HOME reads.
 */
export function homeWorkspace(env: NodeJS.ProcessEnv = process.env): Workspace {
  const root = resolve(farmslotHome(env));
  const checkout = repoRoot();
  return {
    ...workspaceAt(root, checkout),
    projectsDir: resolveFarmPaths({ role: 'gateway', env, checkoutRoot: checkout }).projects,
    homeBacked: true,
  };
}

function homePoolDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolveFarmPaths({ role: 'gateway', env, checkoutRoot: repoRoot() }).pool;
}

/**
 * Resolve the workspace this CLI belongs to.
 * Order: FARMSLOT_WORKSPACE env → parent dir of the repo clone containing state.json.
 * Returns null when this CLI runs from a plain dev checkout with no workspace.
 */
export function resolveWorkspace(env: NodeJS.ProcessEnv = process.env): Workspace | null {
  const root = resolveWorkspaceRoot(env, repoRoot());
  if (root) return workspaceAt(root);
  const home = homeWorkspace(env);
  return existsSync(home.statePath) ? home : null;
}

/**
 * Workspace onboarding commands write to: the install.sh workspace when there is one, else the
 * selected FARMSLOT_HOME once it exists. Null when neither is initialized.
 */
export function onboardingWorkspace(env: NodeJS.ProcessEnv = process.env): Workspace | null {
  const ws = resolveWorkspace(env) ?? homeWorkspace(env);
  return existsSync(ws.root) ? ws : null;
}

export interface InitWorkspaceOptions {
  source: WorkspaceState['source'];
  binDir?: string;
  homeDir?: string;
}

export interface InitWorkspaceResult {
  state: WorkspaceState;
  poolCreated: boolean;
}

function bootstrapPoolSelection(
  ws: Workspace,
  source?: WorkspaceState['source'],
  env: NodeJS.ProcessEnv = process.env,
): { poolDir: string; fileName: string; poolFile: string } {
  const homeBacked = ws.homeBacked;
  const poolDir = homeBacked ? homePoolDir(env) : join(ws.farmslotDir, 'pool');
  const host = hostname().split('.')[0].toLowerCase();
  // An install.sh dev/test workspace gets its own clone, so a pool/<host>.json in the source
  // checkout is a live machine config it must not collide with. A FARMSLOT_HOME workspace
  // registers into the pool its gateway reads, so it keeps this host's existing file.
  const sourcePoolDir = !homeBacked && source?.mode === 'local' ? join(source.path, 'pool') : null;
  const fileName = poolFileName(host, sourcePoolDir);
  const poolFile = homeBacked ? join(poolDir, fileName) : `pool/${fileName}`;
  return { poolDir, fileName, poolFile };
}

/**
 * Create the workspace dirs, the machine pool file and state.json, keeping what exists.
 * install.sh (`workspace init`), `farmslot init` and `farmslot project add` share it.
 */
export function initWorkspaceState(
  ws: Workspace,
  opts: InitWorkspaceOptions,
  env: NodeJS.ProcessEnv = process.env,
): InitWorkspaceResult {
  for (const dir of [ws.root, ws.reposDir, ws.runsDir]) mkdirSync(dir, { recursive: true });
  const existing = readState(ws);
  const bootstrap = bootstrapPoolSelection(ws, opts.source, env);
  const fileName = existing?.pool_file.split('/').pop() ?? bootstrap.fileName;
  const poolFile = existing?.pool_file ?? bootstrap.poolFile;
  const poolAbsPath = resolve(ws.farmslotDir, poolFile);
  const machine = fileName.replace(/\.json$/, '');
  let poolCreated = false;
  if (!existsSync(poolAbsPath)) {
    mkdirSync(dirname(poolAbsPath), { recursive: true });
    const runner = (name: string) => commandPath(name) ?? undefined;
    writePool(
      poolAbsPath,
      generatePool({
        machine,
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        sshUser: env.USER ?? 'farmslot',
        runnerPaths: {
          claude: runner('claude'),
          codex: runner('codex'),
          cursor: runner('cursor-agent'),
          grok: runner('grok'),
          pi: runner('pi'),
        },
      }),
    );
    poolCreated = true;
  }
  const state: WorkspaceState = {
    schema_version: existing?.schema_version ?? STATE_SCHEMA_VERSION,
    source: opts.source,
    machine,
    pool_file: poolFile,
    bin_dir: opts.binDir ?? existing?.bin_dir,
    home_dir: opts.homeDir ?? existing?.home_dir,
    packs: existing?.packs ?? {},
    pool_migrations: existing?.pool_migrations ?? { applied: [] },
  };
  writeState(ws, state);
  return { state, poolCreated };
}

export function readState(ws: Workspace): WorkspaceState | null {
  return readWorkspaceState<WorkspaceState>(ws.root);
}

export function writeState(ws: Workspace, state: WorkspaceState): void {
  writeJsonAtomic(ws.statePath, state);
}

export class WorkspaceLockedError extends Error {}

export const ONBOARDING_LOCK_FILE = '.onboarding.lock';

export interface WorkspaceLockOptions {
  source?: WorkspaceState['source'];
  env?: NodeJS.ProcessEnv;
  /** Override how long to wait for an active reap guard (default 1000ms). */
  guardWaitMs?: number;
}

/**
 * Run `operation` holding the onboarding locks of the workspace and of the pool dir it writes,
 * so concurrent `project add` / `init` / `update` runs cannot interleave their state.json and
 * pool read-modify-write cycles, including runs from separate homes that share one pool. A lock
 * held by a live process refuses; one left by a dead process is reclaimed.
 */
export function withWorkspaceLock<T>(
  ws: Workspace,
  operation: () => T,
  opts: WorkspaceLockOptions = {},
): T {
  const release = acquireWorkspaceLocks(ws, opts);
  try {
    return operation();
  } finally {
    release();
  }
}

/** {@link withWorkspaceLock} for an operation that settles later. */
export async function withWorkspaceLockAsync<T>(
  ws: Workspace,
  operation: () => Promise<T>,
  opts: WorkspaceLockOptions = {},
): Promise<T> {
  const release = acquireWorkspaceLocks(ws, opts);
  try {
    return await operation();
  } finally {
    release();
  }
}

function acquireWorkspaceLocks(ws: Workspace, opts: WorkspaceLockOptions = {}): () => void {
  const env = opts.env ?? process.env;
  const guardWaitMs = opts.guardWaitMs ?? GUARD_WAIT_MS;
  mkdirSync(ws.root, { recursive: true });
  const releaseRoot = acquireLock(join(ws.root, ONBOARDING_LOCK_FILE), ws.root, guardWaitMs);
  try {
    const state = readState(ws);
    let poolDir: string;
    let poolFile: string;
    if (state) {
      poolDir = workspacePoolDir(ws, state, env);
      poolFile = join(poolDir, basename(state.pool_file));
    } else {
      const bootstrap = bootstrapPoolSelection(
        ws,
        opts.source ?? { mode: 'local', path: ws.farmslotDir },
        env,
      );
      const configured = env.FARMSLOT_POOL_DIR?.trim();
      poolDir = !ws.homeBacked && configured ? resolve(configured) : bootstrap.poolDir;
      poolFile = join(poolDir, bootstrap.fileName);
    }
    mkdirSync(poolDir, { recursive: true });
    // Lock where writeJsonAtomic actually writes: a linked pool file is replaced at its target,
    // so a home naming that target directly must meet the same lock.
    const lockDir = existsSync(poolFile) ? dirname(realpathSync(poolFile)) : realpathSync(poolDir);
    if (lockDir === realpathSync(ws.root)) return releaseRoot;
    const releasePool = acquireLock(join(lockDir, ONBOARDING_LOCK_FILE), lockDir, guardWaitMs);
    return () => {
      try {
        releasePool();
      } finally {
        releaseRoot();
      }
    };
  } catch (error) {
    releaseRoot();
    throw error;
  }
}

/**
 * Take `lock`, returning its release. The file appears with its owner already written (a link to
 * a complete staged file), so a reader never sees an empty lock. Release removes only the file
 * this call created.
 */
function acquireLock(lock: string, guarded: string, guardWaitMs: number): () => void {
  const token = `${process.pid} ${randomUUID()}\n`;
  const staged = `${lock}.${randomUUID()}`;
  writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(staged, lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 1) throw error;
        reapDeadLock(lock, guarded, guardWaitMs);
      }
    }
  } finally {
    rmSync(staged, { force: true });
  }
  return () => {
    // Under the reap guard, so a reaper never sees this owner's file vanish and a successor's
    // appear between its read and its unlink. A different file here was replaced by hand: leave it.
    withReapGuard(lock, guarded, guardWaitMs, () => {
      if (readIfPresent(lock) === token) rmSync(lock, { force: true });
    });
  };
}

/** How long to wait for the reap guard, whose holder keeps it for one read and one unlink. */
const GUARD_WAIT_MS = 1_000;

/**
 * Run `operation` holding `<lock>.reap`, the guard both reapers and releasing owners take, so the
 * lock file can change under it only by a new acquisition, which its presence prevents. The guard
 * carries its holder's PID and token (linked atomically like the main lock), so if a holder dies
 * mid-release or mid-reap the next caller safely reclaims it instead of timing out forever.
 */
function withReapGuard<T>(lock: string, guarded: string, waitMs: number, operation: () => T): T {
  const guard = `${lock}.reap`;
  const token = `${process.pid} ${randomUUID()}\n`;
  const staged = `${guard}.${randomUUID()}`;
  writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      try {
        linkSync(staged, guard);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const current = readGuard(guard);
        if (current === undefined) continue;
        if (current !== 'dir') {
          const holder = parseLockPid(current);
          if (holder !== undefined && !processAlive(holder)) {
            if (reclaimDeadGuard(guard, current, waitMs)) continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new WorkspaceLockedError(
            `another onboarding command is reclaiming the lock on ${guarded}; retry, or remove ${guard} if no farmslot command is running`,
          );
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally {
    rmSync(staged, { force: true });
  }
  try {
    return operation();
  } finally {
    if (readGuard(guard) === token) rmSync(guard, { force: true });
  }
}

/**
 * Serialize reclamation of one specific dead `.reap` file so concurrent reapers cannot unlink a
 * live successor's `.reap` after the first reaper removes the dead one.
 */
function reclaimDeadGuard(guard: string, expected: string, waitMs: number): boolean {
  const key = createHash('sha256').update(expected).digest('hex').slice(0, 16);
  const claim = `${guard}.reclaim.${key}`;
  const token = `${process.pid} ${randomUUID()}\n`;
  const staged = `${claim}.${randomUUID()}`;
  writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
  let claimed = false;
  try {
    linkSync(staged, claim);
    claimed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = readGuard(claim);
    if (existing && existing !== 'dir') {
      const claimer = parseLockPid(existing);
      const stat = statSync(claim, { throwIfNoEntry: false });
      if (
        claimer !== undefined &&
        !processAlive(claimer) &&
        stat &&
        Date.now() - stat.mtimeMs >= waitMs &&
        readGuard(guard) === expected &&
        readGuard(claim) === existing
      ) {
        rmSync(claim, { force: true });
      }
    }
    return false;
  } finally {
    rmSync(staged, { force: true });
  }
  try {
    if (readGuard(guard) === expected) rmSync(guard, { force: true });
    return true;
  } finally {
    if (claimed && readGuard(claim) === token) rmSync(claim, { force: true });
  }
}

/**
 * Remove `lock` when its holder has exited, or refuse when it is alive. Under the reap guard no
 * owner releases and no other reaper runs, and a new owner cannot link while the file exists, so
 * the file read here is the one removed.
 */
function reapDeadLock(lock: string, guarded: string, guardWaitMs: number): void {
  withReapGuard(lock, guarded, guardWaitMs, () => {
    const content = readIfPresent(lock);
    // Released since our attempt: the caller takes it again.
    if (content === undefined) return;
    const holder = parseLockPid(content);
    if (holder !== undefined && processAlive(holder)) {
      throw new WorkspaceLockedError(
        `another onboarding command (pid ${holder}) is changing ${guarded}; retry when it finishes`,
      );
    }
    rmSync(lock, { force: true });
  });
}

function parseLockPid(content: string): number | undefined {
  const holder = Number(content.split(/\s/)[0]);
  return Number.isInteger(holder) && holder > 0 ? holder : undefined;
}

function readGuard(file: string): string | 'dir' | undefined {
  try {
    return readFileSync(file, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'EISDIR') return 'dir';
    throw error;
  }
}

function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to another user, so it is alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Hydrate `FARMSLOT_HOME` from the install-time `state.home_dir` when the env var is
 * not already set. Call this once at CLI startup, before anything resolves the home
 * (gateway profiles, pid/log, doctor, the spawned gateway which inherits this env) —
 * otherwise a custom install home silently reverts to ~/.farmslot in any new shell.
 */
export function bootstrapFarmslotHome(env: NodeJS.ProcessEnv = process.env): void {
  if (env.FARMSLOT_HOME) return;
  const ws = resolveWorkspace(env);
  if (!ws || !existsSync(ws.statePath)) return;
  let state: WorkspaceState | null;
  try {
    state = readState(ws);
  } catch {
    // A corrupt state.json is surfaced (and repaired) by `farmslot doctor`; it must not
    // break every other command. Leave FARMSLOT_HOME at its default and continue.
    return;
  }
  if (state?.home_dir) env.FARMSLOT_HOME = state.home_dir;
}

/** Pool ownership follows the selected workspace's installation record. */
export function workspacePoolDir(
  ws: Workspace,
  state: WorkspaceState,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.FARMSLOT_POOL_DIR?.trim();
  return configured ? resolve(configured) : dirname(resolve(ws.farmslotDir, state.pool_file));
}

/** Validation and registration must read and write the same configured pool. */
export function workspacePoolFile(
  ws: Workspace,
  state: WorkspaceState,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(workspacePoolDir(ws, state, env), basename(state.pool_file));
}
