// onboarding/workspace.ts — workspace layout + state file for installed farmslot workspaces.
//
// A workspace is the directory created by install.sh:
//   <workspace>/farmslot/   — farmslot clone (this repo)
//   <workspace>/repos/      — product repo clones (one per slot)
//   <workspace>/runs/       — run archives
//   <workspace>/state.json  — onboarding state (source, packs, migrations)
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import type { PackOrigin, PackPreferences } from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import {
  acquireLock,
  GUARD_WAIT_MS,
  readWorkspaceState,
  resolveWorkspaceRoot,
  WORKSPACE_STATE_FILE,
  WorkspaceLockedError,
} from '@farmslot/slot-config';

import { sessionFarmHome, sessionFarmHomeLost } from '../session-farm-home.js';

import { generatePool, poolFileName, writeJsonAtomic, writePool } from './pool-config.js';
import { commandPath } from './prereqs.js';
import { repoRoot } from './repo-root.js';

export { repoRoot, WorkspaceLockedError };

export const STATE_SCHEMA_VERSION = 1;

export interface PackState {
  source: string;
  hash: string;
  projects: string[];
  slots: string[];
  /** The installed version; absent on installs older than ADR-089. */
  origin?: PackOrigin;
  preferences?: PackPreferences;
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

export const ONBOARDING_LOCK_FILE = '.onboarding.lock';

export interface WorkspaceLockOptions {
  source?: WorkspaceState['source'];
  env?: NodeJS.ProcessEnv;
  /** Override how long to wait for an active reap guard (default 1000ms). */
  guardWaitMs?: number;
  /** Async only: how long to wait for a live holder to finish (default 0: refuse at once). */
  lockWaitMs?: number;
  /** Told each time the wait starts on a different holder. */
  onWait?: (message: string) => void;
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

/**
 * {@link withWorkspaceLock} for an operation that settles later. With `lockWaitMs`, a live holder
 * is retried with backoff (each attempt reclaims a dead one) until both locks are taken.
 */
export async function withWorkspaceLockAsync<T>(
  ws: Workspace,
  operation: () => Promise<T>,
  opts: WorkspaceLockOptions = {},
): Promise<T> {
  const deadline = Date.now() + (opts.lockWaitMs ?? 0);
  let release: (() => void) | undefined;
  for (let delay = 50, told = ''; !release; delay = Math.min(delay * 2, 1_000)) {
    try {
      release = acquireWorkspaceLocks(ws, opts);
    } catch (error) {
      if (!(error instanceof WorkspaceLockedError) || Date.now() >= deadline) throw error;
      if (error.message !== told) opts.onWait?.(`waiting for the lock: ${error.message}`);
      told = error.message;
      await new Promise((wake) => setTimeout(wake, Math.min(delay, deadline - Date.now())));
    }
  }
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
 * Hydrate `FARMSLOT_HOME` from the install-time `state.home_dir` when the env var is
 * not already set. Call this once at CLI startup, before anything resolves the home
 * (gateway profiles, pid/log, doctor, the spawned gateway which inherits this env) —
 * otherwise a custom install home silently reverts to ~/.farmslot in any new shell.
 * Inside a native session, the home that records the session comes first.
 */
export function bootstrapFarmslotHome(env: NodeJS.ProcessEnv = process.env): void {
  if (env.FARMSLOT_HOME) return;
  const sessionHome = sessionFarmHome(env);
  if (sessionHome) {
    env.FARMSLOT_HOME = sessionHome;
    return;
  }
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
  if (!state?.home_dir) return;
  // A session started from a custom home is recorded there. When it is not, the installation's home
  // is no more the session's than the default one: leave it unset so a sign-in is refused.
  const home = sessionFarmHome(env, state.home_dir);
  if (home) env.FARMSLOT_HOME = home;
  else if (!sessionFarmHomeLost(env, state.home_dir)) env.FARMSLOT_HOME = state.home_dir;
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
