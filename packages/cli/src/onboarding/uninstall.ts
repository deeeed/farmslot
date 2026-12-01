// onboarding/uninstall.ts — remove a farmslot installation created by install.sh.
//
// Reads the persisted workspace state (bin_dir, home_dir) so a *custom* install is
// removed at its real locations, not the defaults. Run history and the home dir hold
// things people don't want to lose (archived runs, gateway auth/profiles), so each is
// an explicit keep | backup | delete decision — the caller prompts; this module only
// builds and executes a plan.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import { resolveRunsDir } from '@farmslot/run-bundle';
import { ORCHESTRATOR_TASK_DIR } from '@farmslot/slot-config';

import { GatewayService, type ServiceHost, systemServiceHost } from '../gateway-service.js';

import { readPool } from './pool-config.js';
import { type Workspace, type WorkspaceState } from './workspace.js';

export type Disposition = 'keep' | 'backup' | 'delete';

export interface UninstallOptions {
  history: Disposition;
  home: Disposition;
  historyBackupPath?: string;
  homeBackupPath?: string;
  dryRun: boolean;
  /** --purge: remove the entire workspace dir, including files farmslot did not create
   *  (e.g. a farm pack installer's `.install-logs` / marker files). Without
   *  it, a non-empty workspace root is left in place. */
  purge?: boolean;
}

export interface UninstallPlan {
  workspaceRoot: string;
  /** Removed unless run history is held: the farmslot clone + product-repo clones. */
  installDirs: string[];
  /** Removed unless run history is held: state.json. */
  installFiles: string[];
  runsDir: string;
  /** The gateway's run records and task folders inside the farmslot clone, each moved under
   *  runsDir before a keep or backup, so the clone removal never takes the history with it. */
  historySources: Array<{ from: string; to: string }>;
  homeDir: string;
  history: Disposition;
  home: Disposition;
  historyBackupPath?: string;
  homeBackupPath?: string;
  /** The PATH symlink to remove — only when it is a symlink resolving into this workspace. */
  symlink: string | null;
  /** Absolute path to the pool config (state.pool_file resolved against the farmslot clone) —
   *  read to tear down this workspace's slot tmux sessions before installDirs are removed.
   *  Null when there is no state (nothing to key the teardown off). */
  poolFile: string | null;
  dryRun: boolean;
  /** Remove the whole workspace dir (including files farmslot did not create) once known
   *  targets are gone. See UninstallOptions.purge. */
  purge: boolean;
}

/** Outcome of executeUninstallPlan. `leftovers` is every path a step could not remove
 *  (a still-active writer, a permission error, …). Empty means a clean uninstall; the
 *  caller reports the list and exits non-zero when anything remains. */
export interface UninstallResult {
  leftovers: Array<{ path: string; error: string }>;
  /** Run history that could not be moved out of the clone; the install (clone, state.json,
   *  PATH symlink) stays so the operator can move it by hand and re-run uninstall. */
  stranded: Array<{ from: string; to: string }>;
  /** Where moved run history still sits after its backup archive could not be written; the
   *  install (clone, state.json, PATH symlink) stays so uninstall can be re-run with a working
   *  backup path. */
  historyHeldAt: string | null;
}

/** Refuse to operate on obviously unsafe roots (a bug in state.json must never rm $HOME). */
function assertSafeRoot(dir: string): void {
  if (!dir || !isAbsolute(dir)) {
    throw new Error(`refusing to uninstall an unsafe path: ${dir}`);
  }
  // Canonicalize first: a workspace/home that is a symlink to / or $HOME must not slip past.
  const canon = canonicalPath(dir);
  const home = process.env.HOME ? canonicalPath(process.env.HOME) : '';
  if (canon === '/' || canon === home) {
    throw new Error(`refusing to uninstall an unsafe path: ${dir}`);
  }
}

/**
 * Canonical absolute path: realpath the deepest existing ancestor (resolving symlinks),
 * then re-append any non-existent remainder — so a symlinked parent can't defeat the
 * containment checks below (e.g. a home dir that reaches the workspace via a symlink).
 */
function canonicalPath(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..');
    if (parent === cur) break; // reached the filesystem root
    tail.unshift(cur.slice(parent.length + 1));
    cur = parent;
  }
  const base = realpathSync(cur);
  return tail.length ? join(base, ...tail) : base;
}

/** True when `child` resolves (canonically) to `dir` or a path inside it. */
function isInsideDir(child: string, dir: string): boolean {
  const c = canonicalPath(child);
  const d = canonicalPath(dir);
  return c === d || c.startsWith(d + sep);
}

/** A backup destination must not already exist (no overwrite) nor sit inside a removed dir. */
function assertBackupDest(dest: string, removedDirs: string[]): void {
  if (existsSync(dest)) {
    throw new Error(`backup path already exists (refusing to overwrite): ${dest}`);
  }
  for (const danger of removedDirs) {
    if (isInsideDir(dest, danger)) {
      throw new Error(`backup ${dest} is inside a removed path (${danger})`);
    }
  }
}

/** The PATH symlink is only ours to remove if it is a symlink resolving inside the workspace. */
function resolveOwnedSymlink(binDir: string | undefined, workspaceRoot: string): string | null {
  if (!binDir) return null;
  const link = join(binDir, 'farmslot');
  if (!existsSync(link)) return null;
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    // realpath BOTH sides: on macOS the workspace may sit under a symlinked parent
    // (e.g. /var -> /private/var), which would otherwise fail a raw prefix check.
    const target = realpathSync(link);
    const root = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot);
    return target === root || target.startsWith(root + sep) ? link : null;
  } catch {
    // Broken/unreadable symlink — leave it rather than risk removing a foreign one.
    return null;
  }
}

/** The gateway's run history inside the clone: its run records and each project's task folders. */
function gatewayHistory(ws: Workspace): Array<{ rel: string; path: string }> {
  const sources = [{ rel: 'runs', path: resolveRunsDir(ws.farmslotDir, {}) }];
  const projects = join(ws.farmslotDir, 'projects');
  for (const name of existsSync(projects) ? readdirSync(projects) : []) {
    // A linked project dir is not removed with the clone, so its task folders stay put.
    if (!lstatSync(join(projects, name)).isDirectory()) continue;
    const rel = join('projects', name, ORCHESTRATOR_TASK_DIR);
    sources.push({ rel, path: join(ws.farmslotDir, rel) });
  }
  return sources.filter((source) =>
    lstatSync(source.path, { throwIfNoEntry: false })?.isDirectory(),
  );
}

/** Run records the gateway kept in the clone. */
export function runHistoryCount(ws: Workspace): number {
  try {
    return readdirSync(resolveRunsDir(ws.farmslotDir, {})).filter((name) => name.endsWith('.json'))
      .length;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

export function buildUninstallPlan(
  ws: Workspace,
  state: WorkspaceState | null,
  opts: UninstallOptions,
): UninstallPlan {
  assertSafeRoot(ws.root);
  // A FARMSLOT_HOME workspace runs from the operator's own checkout: install-dir removal
  // would delete that checkout, so this uninstall does not apply to it.
  if (ws.homeBacked) {
    throw new Error(
      `refusing to uninstall: ${ws.root} is a FARMSLOT_HOME workspace using the checkout ${ws.farmslotDir}; remove its state.json, pool and repos by hand`,
    );
  }
  const homeDir = state?.home_dir ?? farmslotHome();
  assertSafeRoot(homeDir);
  // Home and the workspace must be disjoint trees. If either contains the other, removing
  // one clobbers the other: a home above the workspace (e.g. ~/dev) takes kept run history
  // with it, and a home *inside* the workspace is destroyed by the install-dir removal even
  // with home=keep.
  const rootR = canonicalPath(ws.root);
  const homeR = canonicalPath(homeDir);
  if (rootR === homeR || rootR.startsWith(homeR + sep) || homeR.startsWith(rootR + sep)) {
    throw new Error(`refusing to uninstall: home dir ${homeDir} overlaps the workspace ${ws.root}`);
  }
  // A backup written inside a removed dir is destroyed with it; an existing dest would be
  // overwritten. Reject both, before anything is deleted.
  if (opts.history === 'backup' && opts.historyBackupPath) {
    assertBackupDest(opts.historyBackupPath, [ws.runsDir, ws.root, homeDir]);
  }
  if (opts.home === 'backup' && opts.homeBackupPath) {
    assertBackupDest(opts.homeBackupPath, [ws.root, homeDir]);
  }
  // One folder per uninstall, so history kept by an earlier uninstall is never overwritten.
  const kept = join(ws.runsDir, `uninstalled-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  return {
    workspaceRoot: ws.root,
    installDirs: [ws.farmslotDir, ws.reposDir],
    installFiles: [ws.statePath],
    runsDir: ws.runsDir,
    historySources: gatewayHistory(ws).map(({ rel, path }) => ({
      from: path,
      to: join(kept, rel),
    })),
    homeDir,
    history: opts.history,
    home: opts.home,
    historyBackupPath: opts.historyBackupPath,
    homeBackupPath: opts.homeBackupPath,
    symlink: resolveOwnedSymlink(state?.bin_dir, ws.root),
    poolFile: state?.pool_file ? resolve(ws.farmslotDir, state.pool_file) : null,
    dryRun: opts.dryRun,
    purge: Boolean(opts.purge),
  };
}

export interface UninstallHooks {
  step: (label: string) => void;
}

/** tar a directory to destPath; throws (so we never delete what we failed to archive). */
function archiveDir(dir: string, destPath: string): void {
  if (!existsSync(dir)) return;
  const parent = resolve(dir, '..');
  const name = dir.slice(parent.length + 1);
  const result = spawnSync('tar', ['-czf', destPath, '-C', parent, name], { encoding: 'utf-8' });
  if (result.status !== 0) {
    // A partial archive is not a backup. The path was checked absent before the run, so removing
    // it is safe, and the history stays held for a re-run with the same path.
    rmSync(destPath, { force: true });
    throw new Error(`backup failed (tar exited ${result.status}): ${result.stderr || destPath}`);
  }
}

/** rmSync retries specifically on ENOTEMPTY/EBUSY with this maxRetries/retryDelay — the safety
 *  net for any straggler write that lands between teardownSlots() and this removal. Exported
 *  so tests can assert the retry config without racing a real filesystem to trigger it. */
export const REMOVE_PATH_RETRY_OPTIONS = { maxRetries: 5, retryDelay: 200 } as const;

function removePath(p: string): void {
  rmSync(p, { recursive: true, force: true, ...REMOVE_PATH_RETRY_OPTIONS });
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function readPidFile(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    const pid = Number(readFileSync(path, 'utf-8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    // An unreadable pidfile just means we can't target that service — skip it.
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH/EPERM: not a process we can signal — treat as not running.
    return false;
  }
}

/** The command line of `pid`, or '' when it can't be read. */
function psCommand(pid: number): string {
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8' });
  return res.status === 0 && res.stdout ? res.stdout : '';
}

/** Path-boundary match: a command belongs to the workspace only when it references a path
 *  INSIDE it (`workspaceRoot + sep`) or an exact argv token equal to the root. A bare
 *  substring would treat a sibling install (`…/farmslot-2/…`) as belonging to `…/farmslot` —
 *  the same exact-boundary discipline as the tmux `=<session>` teardown. */
function commandMatchesWorkspace(command: string, workspaceRoot: string): boolean {
  if (command.includes(workspaceRoot + sep)) return true;
  return command.split(/\s+/).some((token) => token === workspaceRoot);
}

/** tmux server/client processes are torn down precisely by killTmuxSession (`=<session>`), so
 *  the broad process sweep must never touch them: on a fresh host with no running server, the
 *  server the first `new-session -c <workspace>` starts inherits that cwd in its argv, so it
 *  matches the workspace boundary — and SIGKILLing it kills every session on the shared server
 *  (equivalent to kill-server, taking out other installs' sessions). */
function isManagedTeardownProcess(command: string): boolean {
  const argv0 = command.trim().split(/\s+/)[0] ?? '';
  const base = (argv0.split('/').pop() ?? '').replace(/:$/, ''); // handle `tmux:` (server label)
  return base === 'tmux';
}

/** Whether the workspace process sweep should signal a process with this command line —
 *  exported for a deterministic unit test that does not depend on a host's tmux state. */
export function shouldSweepCommand(command: string, workspaceRoot: string): boolean {
  return commandMatchesWorkspace(command, workspaceRoot) && !isManagedTeardownProcess(command);
}

/** True when pid's command line runs out of `workspaceRoot` — so a stale pidfile whose pid
 *  the OS reused for an unrelated process can never be signalled by uninstall. */
function pidBelongsToWorkspace(pid: number, workspaceRoot: string): boolean {
  const command = psCommand(pid);
  return command ? commandMatchesWorkspace(command, workspaceRoot) : false;
}

/** Unload and remove the gateway LaunchAgents whose installed checkout lies in `workspaceRoot`. */
async function unloadWorkspaceGatewayServices(
  workspaceRoot: string,
  homeDir: string,
  homeDisposition: UninstallPlan['home'],
  host: ServiceHost,
  hooks: UninstallHooks,
): Promise<void> {
  if (host.platform !== 'darwin') return;
  const canonicalHome = canonicalPath(homeDir);
  const owned: GatewayService[] = [];
  for (const instance of ['prod', 'dev'] as const) {
    const service = new GatewayService(host, instance, homeDir);
    const installed = service.definition();
    if (!installed) continue;
    if (isInsideDir(installed.root, workspaceRoot)) {
      owned.push(service);
      continue;
    }
    if (
      homeDisposition !== 'keep' &&
      (canonicalPath(installed.home) === canonicalHome || isInsideDir(installed.home, homeDir))
    ) {
      throw new Error(
        `refusing to ${homeDisposition} ${homeDir}: ${service.label} from ${installed.root} still uses ${installed.home}; uninstall or reconfigure that service first`,
      );
    }
  }
  for (const service of owned) {
    if (await service.uninstallIf((current) => isInsideDir(current.root, workspaceRoot))) {
      hooks.step(`unloaded ${service.label}`);
    }
  }
}

/** Stop a farmslot service (gateway/node) recorded in `pidFile` before its files are removed.
 *  Otherwise a live gateway keeps writing state (e.g. .monitor_state.json) into the tree being
 *  deleted → ENOTEMPTY. The `up` command starts these detached (process-group leaders), so a
 *  group kill (-pid) takes down the tsx wrapper + node + esbuild children together. */
async function stopService(
  pidFile: string,
  label: string,
  workspaceRoot: string,
  hooks: UninstallHooks,
): Promise<void> {
  const pid = readPidFile(pidFile);
  if (!pid || !isAlive(pid)) return;
  if (!pidBelongsToWorkspace(pid, workspaceRoot)) return;

  let signalled = false;
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig); // whole detached group first
      signalled = true;
    } catch {
      try {
        process.kill(pid, sig); // fall back to the single process
        signalled = true;
      } catch {
        // Already gone between checks — nothing to signal.
      }
    }
  };

  signal('SIGTERM');
  for (let i = 0; i < 20 && isAlive(pid); i++) await delay(250); // up to ~5s for a clean exit
  if (isAlive(pid)) signal('SIGKILL');
  // Only report a stop we actually issued — the process may have exited on its own between
  // the alive check and the signal, in which case we did nothing.
  if (signalled) hooks.step(`stopped ${label} (pid ${pid})`);
}

/** Apply a directory's keep|backup|delete decision. Returns whether it was removed. */
function disposeOf(
  dir: string,
  disposition: Disposition,
  backupPath: string | undefined,
  hooks: UninstallHooks,
): boolean {
  if (!existsSync(dir)) return true;
  switch (disposition) {
    case 'keep':
      hooks.step(`kept ${dir}`);
      return false;
    case 'backup':
      if (!backupPath) throw new Error(`backup path required to back up ${dir}`);
      archiveDir(dir, backupPath);
      removePath(dir);
      hooks.step(`backed up ${dir} -> ${backupPath}`);
      return true;
    case 'delete':
      removePath(dir);
      hooks.step(`deleted ${dir}`);
      return true;
  }
}

/** Best-effort: kill a slot's tmux session. Scoped to one session id — never kill-server,
 *  which would take down other installs' sessions on the shared default tmux server. The `=`
 *  prefix forces an exact-name match: without it, tmux falls back to prefix matching when no
 *  exact session exists, so a dead session `mm` in this workspace's pool would kill an
 *  unrelated live `mm-1`/`mmprod-1` on the same server — exactly the cross-install kill this
 *  teardown exists to avoid. Any failure (tmux missing, session already gone) is silently
 *  ignored; a killed session is reported so the operator can see what was torn down. */
function killTmuxSession(session: string, hooks: UninstallHooks): void {
  const result = spawnSync('tmux', ['kill-session', '-t', `=${session}`], { encoding: 'utf-8' });
  if (result.status === 0) hooks.step(`stopped tmux session ${session}`);
}

/** Best-effort: drop a watchman watch on a slot repo so its file-event daemon stops touching
 *  the tree before removal. Skips silently when watchman isn't installed. */
function watchmanForget(repo: string, hooks: UninstallHooks): void {
  const result = spawnSync('watchman', ['watch-del', repo], { encoding: 'utf-8' });
  if (result.error) return; // watchman not installed — nothing to do
  if (result.status === 0) hooks.step(`stopped watchman watch on ${repo}`);
}

/** Tear down this workspace's slot processes before installDirs (repos + the farmslot clone)
 *  are removed. Uninstall stops the gateway/node (step 0) but never touched per-slot tmux
 *  sessions — metro/watchman/dev-server running inside one keeps writing into repos/<slot>
 *  while removePath deletes it, racing into ENOTEMPTY. Reads the pool this workspace recorded
 *  at install time and kills exactly its slot sessions; every step is best-effort and never
 *  fatal — a stuck or already-gone session must not block the rest of uninstall. */
function teardownSlots(poolFile: string | null, hooks: UninstallHooks): void {
  if (!poolFile || !existsSync(poolFile)) return;
  let slots: { session: string; repo: string }[];
  try {
    slots = readPool(poolFile).slots;
  } catch {
    return; // unreadable/invalid pool — nothing to key the teardown off
  }
  for (const slot of slots) {
    try {
      killTmuxSession(slot.session, hooks);
      watchmanForget(slot.repo, hooks);
    } catch (err) {
      hooks.step(
        `slot ${slot.session} teardown warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Drop any watchman watch whose root is inside the workspace, then verify none remain. The
 *  per-slot watchmanForget only covers pool repos; a watch on the workspace root or a repo the
 *  pool no longer lists keeps the daemon touching the tree during removal → ENOTEMPTY. Scoped
 *  to this workspace (never watch-del-all), so other installs' watches on the shared daemon
 *  survive. Best-effort: silent when watchman is absent. */
function stopWatchmanForWorkspace(workspaceRoot: string, hooks: UninstallHooks): void {
  const list = spawnSync('watchman', ['watch-list', '-j'], { encoding: 'utf-8' });
  if (list.error || list.status !== 0 || !list.stdout) return; // not installed / nothing watched
  let roots: string[] = [];
  try {
    const parsed = JSON.parse(list.stdout) as { roots?: unknown };
    if (Array.isArray(parsed.roots))
      roots = parsed.roots.filter((r): r is string => typeof r === 'string');
  } catch {
    return;
  }
  for (const root of roots) {
    if (!isInsideDir(root, workspaceRoot)) continue;
    const del = spawnSync('watchman', ['watch-del', root], { encoding: 'utf-8' });
    if (del.status === 0) hooks.step(`stopped watchman watch on ${root}`);
  }
}

/** Kill processes still holding the workspace tree open before it is removed. The teardown
 *  stops gateway/node/tmux, but leaked writers (a `tail -F …/metro.log`, a stray dev server,
 *  a viewer) survive and keep writing while removePath deletes — the ENOTEMPTY race. pgrep -f
 *  the workspace path finds them; each match is confirmed against `ps -o command=` via a path
 *  boundary (no sibling-install over-match), tmux server/client processes are left to the
 *  precise session teardown, and the uninstall process and its parent shell are excluded.
 *  SIGTERM, then SIGKILL any survivor. Best-effort: silent when pgrep is unavailable. */
async function sweepWorkspaceProcesses(
  workspaceRoot: string,
  hooks: UninstallHooks,
): Promise<void> {
  const res = spawnSync('pgrep', ['-f', workspaceRoot], { encoding: 'utf-8' });
  if (res.error) return; // pgrep not available — nothing we can sweep
  const self = process.pid;
  const parent = process.ppid;
  const pids = (res.stdout || '')
    .split('\n')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n !== self && n !== parent);
  for (const pid of pids) {
    if (!isAlive(pid)) continue;
    const command = psCommand(pid);
    if (!command || !shouldSweepCommand(command, workspaceRoot)) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue; // already gone
    }
    for (let i = 0; i < 8 && isAlive(pid); i++) await delay(250); // up to ~2s to exit cleanly
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // exited between the check and the signal
      }
    }
    hooks.step(`stopped process holding workspace (pid ${pid})`);
  }
}

export async function executeUninstallPlan(
  plan: UninstallPlan,
  hooks: UninstallHooks,
  serviceHost: ServiceHost = systemServiceHost(),
): Promise<UninstallResult> {
  const leftovers: UninstallResult['leftovers'] = [];
  const stranded: UninstallResult['stranded'] = [];
  if (plan.dryRun) return { leftovers, stranded, historyHeldAt: null };

  // Each removal is wrapped: a failed step records the leftover path and CONTINUES, so one
  // stuck directory can never abort the rest of the plan (notably the PATH symlink removal,
  // whose omission leaves a dangling `farmslot` on PATH). Missing paths are a no-op — a
  // re-run over a half-removed workspace completes cleanly.
  const remove = (path: string, label: string): void => {
    if (!existsSync(path)) return;
    try {
      removePath(path);
      hooks.step(`removed ${label}`);
    } catch (err) {
      const error = errMessage(err);
      leftovers.push({ path, error });
      hooks.step(`could not remove ${label}: ${error}`);
    }
  };
  /** Returns false when the disposition threw. */
  const dispose = (
    dir: string,
    disposition: Disposition,
    backupPath: string | undefined,
  ): boolean => {
    try {
      disposeOf(dir, disposition, backupPath, hooks);
      return true;
    } catch (err) {
      const error = errMessage(err);
      leftovers.push({ path: dir, error });
      hooks.step(`could not remove ${dir}: ${error}`);
      return false;
    }
  };

  // Stop-phase steps are best-effort: an unexpected throw (a spawn failure, an unreadable
  // pool) must warn and continue, never abort before a single removal has run — the same
  // isolation the removal steps get.
  const safeStop = async (label: string, fn: () => void | Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      hooks.step(`${label} teardown warning: ${errMessage(err)}`);
    }
  };

  // 0. A gateway LaunchAgent (`farmslot gateway install`) is KeepAlive: launchd would respawn it
  //    while its files are removed and keep it registered against deleted paths. Unload each
  //    one whose installed checkout is in this workspace, before the pidfile stops and sweep.
  //    One that cannot be unloaded holds the whole workspace: nothing is moved or removed.
  try {
    await unloadWorkspaceGatewayServices(
      plan.workspaceRoot,
      plan.homeDir,
      plan.home,
      serviceHost,
      hooks,
    );
  } catch (err) {
    const error = `its gateway service could not be unloaded: ${errMessage(err)}`;
    hooks.step(`${error}; nothing was removed`);
    for (const path of [plan.workspaceRoot, plan.homeDir]) leftovers.push({ path, error });
    return { leftovers, stranded, historyHeldAt: null };
  }

  // 0. Stop running services first. Their pidfiles live in homeDir (removed in step 2), and a
  //    live gateway/node keeps writing into the workspace being deleted → ENOTEMPTY. Must run
  //    before homeDir is touched, regardless of the home keep/backup/delete decision.
  await safeStop('local node', () =>
    stopService(join(plan.homeDir, 'node.pid'), 'local node', plan.workspaceRoot, hooks),
  );
  await safeStop('gateway', () =>
    stopService(join(plan.homeDir, 'gateway.pid'), 'gateway', plan.workspaceRoot, hooks),
  );

  // 0.5. Stop everything still writing into the tree before any removal: per-slot tmux
  //      sessions, workspace-scoped watchman watches, and leaked writer processes.
  await safeStop('slots', () => teardownSlots(plan.poolFile, hooks));
  await safeStop('watchman', () => stopWatchmanForWorkspace(plan.workspaceRoot, hooks));
  await safeStop('process sweep', () => sweepWorkspaceProcesses(plan.workspaceRoot, hooks));

  // 1. The gateway keeps run records and task folders inside the clone, so a keep or backup
  //    first moves them under runsDir. A move that fails keeps the clone, state.json and the
  //    PATH symlink, so nothing takes that history with it and a re-run works.
  if (plan.history !== 'delete') {
    for (const source of plan.historySources) {
      try {
        mkdirSync(dirname(source.to), { recursive: true });
        renameSync(source.from, source.to);
        hooks.step(`moved ${source.from} -> ${source.to}`);
      } catch (err) {
        stranded.push(source);
        const error = errMessage(err);
        leftovers.push({ path: source.from, error: `run history not moved: ${error}` });
        hooks.step(`could not move run history ${source.from}: ${error}`);
      }
    }
  }
  // 2. History. A backup whose archive could not be written keeps the dir (disposeOf throws
  //    before deleting): the history is then held like unmoved history, never removed below.
  const historyDisposed = dispose(plan.runsDir, plan.history, plan.historyBackupPath);
  const backupMissing =
    plan.history === 'backup' && !(plan.historyBackupPath && existsSync(plan.historyBackupPath));
  const historyHeldAt =
    !historyDisposed && backupMissing && existsSync(plan.runsDir) ? plan.runsDir : null;
  const historyHeld = stranded.length > 0 || historyHeldAt !== null;

  // 3. Remove the PATH symlink early — a later failure must never leave a dangling `farmslot`
  //    on PATH pointing into a half-removed workspace. Held history keeps it for the re-run.
  if (plan.symlink && !historyHeld) remove(plan.symlink, `symlink ${plan.symlink}`);

  dispose(plan.homeDir, plan.home, plan.homeBackupPath);

  // 4. Always-remove install artifacts. While history is held they all stay: the clone may hold
  //    the history and the PATH symlink points into it, and state.json drives the re-run, which
  //    then removes them (repos included).
  for (const path of [...plan.installDirs, ...plan.installFiles]) {
    if (historyHeld) {
      hooks.step(`kept ${path}: run history is not yet kept or backed up`);
      continue;
    }
    remove(path, path);
  }

  // 5. Workspace dir. --purge removes it wholesale, including files farmslot did not create,
  //    but never history kept on request or left unmoved; otherwise only an empty root is
  //    removed (kept history/home files are preserved).
  if (existsSync(plan.workspaceRoot)) {
    // A successful backup has already removed runsDir, so only kept or held history remains.
    const kept = [
      ...(plan.history !== 'delete' ? [plan.runsDir] : []),
      ...(historyHeld ? [...plan.installDirs, ...plan.installFiles] : []),
    ].filter((path) => existsSync(path));
    if (plan.purge && kept.length === 0) {
      remove(plan.workspaceRoot, `workspace ${plan.workspaceRoot} (everything)`);
    } else if (plan.purge) {
      for (const entry of readdirSync(plan.workspaceRoot)) {
        const path = join(plan.workspaceRoot, entry);
        if (!kept.includes(path)) remove(path, path);
      }
      hooks.step(`kept ${kept.join(', ')} in workspace ${plan.workspaceRoot}`);
    } else {
      try {
        if (readdirSync(plan.workspaceRoot).length === 0) {
          rmdirSync(plan.workspaceRoot);
          hooks.step(`removed empty workspace ${plan.workspaceRoot}`);
        } else {
          hooks.step(`kept non-empty workspace ${plan.workspaceRoot} (contains kept files)`);
        }
      } catch (err) {
        const error = errMessage(err);
        leftovers.push({ path: plan.workspaceRoot, error });
        hooks.step(`could not remove workspace ${plan.workspaceRoot}: ${error}`);
      }
    }
  }

  return { leftovers, stranded, historyHeldAt };
}
