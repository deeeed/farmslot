// onboarding/add.ts — engine for `farmslot project add <source>`.
//
// Pipeline: resolve source → validate pack → register projects → blobless-clone
// product repos → register slots in the pool → run existing lifecycle scripts
// (sync-fixtures.sh, setup-slot.sh, preflight hook, preflight-slot.sh) → pack
// hooks → state. Idempotent: re-running the same source no-ops/repairs and
// never duplicates slots.
//
// Note: prepare-slot.sh is deliberately NOT called here — it delegates to the
// gateway (slot.prepare RPC) and onboarding must work before any gateway runs.
// Slot readiness is proven by the project preflight hook + preflight-slot.sh.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

import { defaultBranchProbeCommand, readDefaultBranchProbe } from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  listPackOwnedEntries,
  packEntryLinkTarget,
} from '@farmslot/protocol/node/pack-portability';
import {
  effectiveSlotMode,
  ORCHESTRATOR_TASK_DIR,
  parseProjectRequires,
  scaffoldRequiredFiles,
} from '@farmslot/slot-config';

import { gitOriginUrl, isShallowRepo } from './git-probe.js';
import {
  decideAddAction,
  expandPackVars,
  hashPackDir,
  type PackJson,
  type PackProject,
  projectName,
  projectShortName,
  validatePackDir,
} from './pack.js';
import {
  backfillMetroPort,
  defaultDevServerResource,
  defaultResources,
  platformResourceKeys,
  readPool,
  registerSlot,
  writePool,
} from './pool-config.js';
import { planProjectJson } from './project-defaults.js';
import { resolveProjectSlotSizing } from './slot-sizing.js';
import {
  initWorkspaceState,
  readState,
  withWorkspaceLock,
  type Workspace,
  workspacePoolDir,
  workspacePoolFile,
  type WorkspaceState,
  writeState,
} from './workspace.js';

export interface AddStep {
  label: string;
  detail?: string;
}

export interface AddProgress {
  step: (s: AddStep) => void;
  info: (msg: string) => void;
  /** JSON mode: child process output goes to stderr so stdout stays pure JSON. */
  childOutputToStderr?: boolean;
}

export interface ProjectAddOptions {
  /** Register/clone/sync fixtures only; defer setup/build/preflight/smoke. */
  noSetup?: boolean;
  /** Limit the add/repair to these project names or pack short names. */
  projects?: string[];
  /** Override slot counts per project: `<N>` (single project) or `<project=N>` (`1..32`). */
  slots?: string[];
  /** Limit initially enabled slots per project: `<N>` or `<project=N>` (`0..slots`); extra slots get `enabled: false`. */
  activeSlots?: string[];
  /** Existing checkouts registered as slot 1 of the project whose repo_url their origin tracks. */
  adopt?: string[];
  /** Local checkout new slot clones borrow objects from (`--reference-if-able --dissociate`). */
  reference?: string;
}

/** spawnSync stdio config honoring the JSON-mode stdout contract. */
function childStdio(progress: AddProgress): 'inherit' | [number, number, number] {
  return progress.childOutputToStderr ? [0, 2, 2] : 'inherit';
}

export class AddError extends Error {}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; stdio?: 'inherit' | [number, number, number] },
): void {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: opts.stdio ?? 'inherit',
  });
  if (result.error) throw new AddError(`${cmd} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new AddError(`${cmd} ${args.join(' ')} exited ${result.status} (cwd ${opts.cwd})`);
  }
}

function isGitUrl(source: string): boolean {
  return /^(https?|ssh|git):\/\//.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);
}

/** Equivalent-URL compare: .git suffix and trailing slashes don't make a different repo. */
function sameRepoUrl(a: string, b: string): boolean {
  const normalize = (u: string): string => u.replace(/\/+$/, '').replace(/\.git$/, '');
  return normalize(a) === normalize(b);
}

function updatePackSubmodules(
  dest: string,
  ws: Workspace,
  stdio: 'inherit' | [number, number, number],
): void {
  run('git', ['-C', dest, 'submodule', 'sync', '--recursive', '--quiet'], {
    cwd: ws.root,
    stdio,
  });
  try {
    run(
      'git',
      ['-C', dest, 'submodule', 'update', '--init', '--recursive', '--remote', '--quiet'],
      {
        cwd: ws.root,
        stdio,
      },
    );
  } catch (err) {
    throw new AddError(
      `${err instanceof Error ? err.message : String(err)} — submodule update failed in ${dest}; fix submodule access (SSH keys) or remove that clone and re-run project add`,
    );
  }
}

/** Resolve a pack source (local dir or git URL) to a local pack directory. */
export function resolvePackSource(
  source: string,
  ws: Workspace,
  stdio: 'inherit' | [number, number, number] = 'inherit',
): string {
  if (isGitUrl(source)) {
    const name = basename(source).replace(/\.git$/, '');
    const dest = join(ws.root, 'packs', name);
    if (existsSync(join(dest, '.git'))) {
      // Same-named packs from different remotes must not silently share a clone.
      const origin = gitOriginUrl(dest);
      if (!sameRepoUrl(origin, source)) {
        throw new AddError(
          `pack clone ${dest} tracks ${origin || '(no origin remote)'}, not ${source} — remove it or rename one pack repo`,
        );
      }
      run('git', ['-C', dest, 'fetch', 'origin', '--quiet'], { cwd: ws.root, stdio });
      // Track the remote's CURRENT default branch, not the one cached at clone time.
      run('git', ['-C', dest, 'remote', 'set-head', 'origin', '--auto'], { cwd: ws.root, stdio });
      run('git', ['-C', dest, 'reset', '--hard', '--quiet', 'origin/HEAD'], {
        cwd: ws.root,
        stdio,
      });
      // reset --hard moves submodule POINTERS but not their working trees —
      // sync+update or the pack would keep serving stale project content.
      updatePackSubmodules(dest, ws, stdio);
    } else {
      mkdirSync(join(ws.root, 'packs'), { recursive: true });
      // Clone the pack shell, then init/update submodules at each project's
      // tracked branch (usually main) — not the stale gitlink in the pack commit.
      run('git', ['clone', '--quiet', source, dest], {
        cwd: ws.root,
        stdio,
      });
      updatePackSubmodules(dest, ws, stdio);
    }
    return dest;
  }
  const dir = resolve(source);
  if (!existsSync(dir)) {
    throw new AddError(`pack source not found: ${dir} (expected a local directory or git URL)`);
  }
  return dir;
}

function hookEnv(ws: Workspace): Record<string, string> {
  return {
    FARMSLOT_WORKSPACE: ws.root,
    FARMSLOT_DIR: ws.farmslotDir,
    FARMSLOT_REPOS_DIR: ws.reposDir,
  };
}

function runPackHook(
  pack: PackJson,
  hook: keyof NonNullable<PackJson['hooks']>,
  packDir: string,
  ws: Workspace,
  progress: AddProgress,
): void {
  const cmd = pack.hooks?.[hook];
  if (!cmd) return;
  progress.info(`running pack hook ${hook}: ${cmd}`);
  run('bash', ['-c', cmd], { cwd: packDir, env: hookEnv(ws), stdio: childStdio(progress) });
}

interface RegisteredProject {
  name: string;
  short: string;
  platform: string;
  repoUrl: string;
  defaultBranch: string;
  runtimeDir: string;
  preflight?: string;
  slots: number;
}

/**
 * Refuse to replace a registered project dir this pack does not own: another
 * pack's project, or a pre-existing unowned project dir. Full-replace would
 * silently destroy it and adopt its slots.
 *
 * MUST be checked against the PRE-claim state: once the pack has claimed its
 * project list in state.json, ownedByThisPack is always true and the unowned
 * check is unreachable.
 */
export function assertProjectOwnership(
  name: string,
  packName: string,
  state: WorkspaceState,
  dest: string,
): void {
  for (const [otherPack, packState] of Object.entries(state.packs)) {
    if (otherPack !== packName && packState.projects.includes(name)) {
      throw new AddError(
        `project '${name}' is owned by pack '${otherPack}' — packs collide on a project dir name`,
      );
    }
  }
  const ownedByThisPack = state.packs[packName]?.projects.includes(name) ?? false;
  if (!ownedByThisPack && existsSync(dest)) {
    throw new AddError(
      `projects/${name} already exists but is not registered to any pack — move it aside before adding this pack`,
    );
  }
}

/** Subset of `paths` (relative to `src`) that the pack source's git ignores. */
function packIgnoredFiles(src: string, paths: string[]): Set<string> {
  if (paths.length === 0) return new Set();
  // check-ignore exits 0 (some ignored, listed on stdout), 1 (none), or 128
  // (src is not a git repo / other error). Only a git pack source carries the
  // ignore signal that distinguishes operator-owned files from deleted ones.
  const result = spawnSync('git', ['-C', src, 'check-ignore', '--', ...paths], {
    encoding: 'utf-8',
  });
  if (result.status !== 0 && result.status !== 1) return new Set();
  return new Set(
    result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

/**
 * Relative paths of REGULAR files under `dest` that should survive the
 * full-replace: present in the workspace project dir, absent from the pack
 * `src`, AND ignored by the pack source's git — i.e. operator-owned files the
 * pack intentionally does not ship (filled fixture secrets, local skills/notes
 * the pack lists in .gitignore alongside .sample templates).
 *
 * The git-ignore test is what makes this safe: a file a pack UPDATE deleted is
 * also absent from `src`, but it was tracked (not ignored), so it is excluded
 * and correctly disappears — full-replace still removes stale pack files.
 * `.git`/`node_modules`, symlinks (lstat reports dir-symlinks as not-a-dir, so
 * readFileSync would EISDIR on restore), and empty operator dirs are not
 * preserved. A non-git pack source yields no signal → nothing preserved
 * (matches the prior full-replace; real packs are git clones/submodules).
 * A real project dir keeps its farm-owned dirs in place, so they are not scanned.
 * Files the pack's project.json declares in `requires.files` are operator-owned
 * by definition (scaffolded from a sample, then filled in) and survive too, including
 * when the pack ships the same path.
 */
export function operatorAddedFiles(dest: string, src: string): string[] {
  if (!existsSync(dest)) return [];
  const skipFarmDirs = keepsFarmDirs(dest);
  const candidates: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(dest, rel))) {
      if (entry === '.git' || entry === 'node_modules') continue;
      if (!rel && skipFarmDirs && FARM_DIRS.includes(entry)) continue;
      const childRel = rel ? join(rel, entry) : entry;
      const stat = lstatSync(join(dest, childRel));
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(childRel);
      } else if (!existsSync(join(src, childRel))) {
        candidates.push(childRel);
      }
    }
  };
  walk('');
  const ignored = packIgnoredFiles(src, candidates);
  const required = requiredProjectFiles(src);
  // A declared required file belongs to the operator even when the pack also ships that path:
  // the installed copy (filled in after scaffolding) wins over the pack's.
  const shipped = [...required].filter(
    (rel) =>
      !candidates.includes(rel) &&
      lstatSync(join(dest, rel), { throwIfNoEntry: false })?.isFile() === true,
  );
  return [...candidates.filter((rel) => ignored.has(rel) || required.has(rel)), ...shipped];
}

/** Project-relative paths a pack project's `requires.files` declares. */
function requiredProjectFiles(src: string): Set<string> {
  const projectJson = join(src, 'project.json');
  if (!existsSync(projectJson)) return new Set();
  const config = JSON.parse(readFileSync(projectJson, 'utf-8')) as { requires?: unknown };
  const { requires } = parseProjectRequires(config.requires);
  return new Set(
    (requires?.files ?? [])
      .map((file) => normalize(file.path))
      .filter((rel) => !isAbsolute(rel) && !rel.startsWith('~') && !rel.startsWith('..')),
  );
}

/** Where a pack sync copies the files it replaced or removed, under the farmslot clone. */
export const PACK_SYNC_BACKUPS = '.pack-sync-backups';
/** Hand-curated project learnings: the farm's notes, not pack content. */
const LEARNINGS_DIR = 'learnings';
/**
 * Dirs the farm writes inside a project: the gateway's run task root (every run's retained task
 * inputs and evidence) and the learnings.
 */
const FARM_DIRS = [ORCHESTRATOR_TASK_DIR, LEARNINGS_DIR];

/**
 * A real project dir keeps its farm-owned dirs across a pack replace; a
 * linked or missing one is replaced as a whole, so nothing inside a link target is deleted.
 */
function keepsFarmDirs(dest: string): boolean {
  return lstatSync(dest, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/**
 * Files a pack replace of a real project dir would lose: ones the pack does not ship, or whose
 * content (or link target) differs from what registration installs. Farm-owned dirs stay in
 * place, `.git`/`node_modules` are not compared, and `restored` files come back after the copy.
 */
/** lstat that also reads a path under a non-directory (the pack turned a dir into a file) as absent. */
function lstatIfPresent(file: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function filesPackReplaces(
  dest: string,
  src: string,
  installed: (rel: string) => Buffer,
  restored: Set<string>,
): string[] {
  const lost: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(dest, rel))) {
      if (entry === '.git' || entry === 'node_modules') continue;
      if (!rel && FARM_DIRS.includes(entry)) continue;
      const childRel = rel ? join(rel, entry) : entry;
      const stat = lstatSync(join(dest, childRel));
      if (stat.isDirectory()) {
        walk(childRel);
        continue;
      }
      if (restored.has(childRel)) continue;
      const shipped = lstatIfPresent(join(src, childRel));
      const same = stat.isSymbolicLink()
        ? shipped?.isSymbolicLink() &&
          readlinkSync(join(src, childRel)) === readlinkSync(join(dest, childRel))
        : shipped?.isFile() && installed(childRel).equals(readFileSync(join(dest, childRel)));
      if (!same) lost.push(childRel);
    }
  };
  walk('');
  return lost;
}

function projectPaths(proj: PackProject, packDir: string, ws: Workspace) {
  const name = projectName(proj);
  return { name, src: join(packDir, proj.dir), dest: join(ws.projectsDir, name) };
}

/** Restore only links that match Node's old conversion of this pack's relative links. */
export function repairRegisteredProjectLinks(
  proj: PackProject,
  packDir: string,
  ws: Workspace,
  state: WorkspaceState,
  packName: string,
): number {
  const { name, src, dest } = projectPaths(proj, packDir, ws);
  if (!existsSync(dest) || !state.packs[packName]?.projects.includes(name)) return 0;
  assertProjectOwnership(name, packName, state, dest);
  const root = realpathSync(dest);
  let repaired = 0;
  for (const entry of listPackOwnedEntries(src)) {
    const relative = packEntryLinkTarget(entry);
    if (relative === undefined || isAbsolute(relative)) continue;
    const target = join(dest, entry.rel);
    let installed: string;
    try {
      installed = readlinkSync(target);
    } catch (error) {
      if (['ENOENT', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      throw error;
    }
    const sourceParent = dirname(join(src, entry.rel));
    if (
      installed !== resolve(sourceParent, relative) &&
      installed !== resolve(realpathSync(sourceParent), relative)
    )
      continue;
    const parent = realpathSync(dirname(target));
    if (parent !== root && !parent.startsWith(root + sep))
      throw new AddError(`Cannot repair pack link outside project: ${entry.rel}`);
    const temporary = target + '.relative-pack-link-' + randomUUID();
    try {
      symlinkSync(relative, temporary);
      // An operator may have changed the link since the ownership scan.
      if (readlinkSync(target) !== installed) continue;
      renameSync(temporary, target);
      repaired++;
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return repaired;
}

const PRESERVED_STAGE = '-preserved';

/**
 * Write `content` to a private sibling temp file, apply `mode`, then atomically rename over
 * `target` so restored files never appear with umask-default permissions or truncated bytes.
 */
function writeFileAtomic(target: string, content: Buffer, mode: number): void {
  const perms = mode & 0o7777;
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    chmodSync(temporary, perms);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Retire a published stage atomically out of the `*-preserved` namespace before removing its
 * files, so a crash mid-delete cannot leave a partially deleted stage eligible for replay.
 */
function retirePreservedStage(stage: string): void {
  if (!existsSync(stage)) return;
  const retiring = join(dirname(stage), `.${basename(stage)}.${randomUUID()}.deleting`);
  try {
    renameSync(stage, retiring);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  rmSync(retiring, { recursive: true, force: true });
}

/**
 * Why writing `rel` under `root` would leave `root`: a component that is a link, or a parent that
 * is not a directory. Undefined when the write stays inside.
 */
function pathCollision(root: string, rel: string): string | undefined {
  const parts = rel.split(sep);
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join(sep);
    const stat = lstatIfPresent(join(root, sub));
    if (!stat) return undefined;
    if (stat.isSymbolicLink()) return `a link at ${sub}`;
    if (i < parts.length && !stat.isDirectory()) return `a file at ${sub}`;
    if (i === parts.length && !stat.isFile()) return `a directory at ${sub}`;
  }
  return undefined;
}

/**
 * Replace the pack's project.json copy, never writing through a link the pack ships there. Runs
 * before any recovery stage retires, so an interrupted sync still replays the kept defaults.
 */
function installProjectJson(path: string, content: Buffer, pack: string): void {
  const shipped = lstatSync(path);
  if (shipped.isSymbolicLink()) throw new AddError(`${pack} ships ${path} as a link`);
  writeFileAtomic(path, content, shipped.mode);
}

/** Copy every file of each `*-preserved` stage into `dest`, oldest first; returns the stages. */
function replayInterruptedStages(
  backups: string,
  dest: string,
  name: string,
  progress: AddProgress,
): string[] {
  const stages = existsSync(backups)
    ? readdirSync(backups)
        .filter((entry) => entry.endsWith(PRESERVED_STAGE))
        .sort()
        .map((entry) => join(backups, entry))
    : [];
  if (stages.length === 0) return [];
  const destStat = lstatIfPresent(dest);
  if (destStat?.isSymbolicLink()) {
    throw new AddError(
      `an interrupted sync left operator files of projects/${name} in ${stages[0]}, but projects/${name} is now a symlink; copy them back by hand, remove ${stages[0]}, then re-add`,
    );
  }
  if (destStat && !destStat.isDirectory()) {
    throw new AddError(
      `an interrupted sync left operator files of projects/${name} in ${stages[0]}, but projects/${name} is not a directory; copy them back by hand, remove ${stages[0]}, then re-add`,
    );
  }
  for (const stage of stages) {
    const files: string[] = [];
    const walk = (rel: string): void => {
      for (const entry of readdirSync(join(stage, rel))) {
        const childRel = rel ? join(rel, entry) : entry;
        if (lstatSync(join(stage, childRel)).isDirectory()) walk(childRel);
        else files.push(childRel);
      }
    };
    walk('');
    for (const rel of files) {
      const collision = pathCollision(dest, rel);
      if (collision) {
        throw new AddError(
          `an interrupted sync left operator files of projects/${name} in ${stage}, but projects/${name} now has ${collision}; copy them back by hand, remove ${stage}, then re-add`,
        );
      }
    }
    for (const rel of files) {
      const stagedFile = join(stage, rel);
      const target = join(dest, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomic(target, readFileSync(stagedFile), statSync(stagedFile).mode);
    }
    progress.info(
      `restored ${files.length} operator file(s) in projects/${name} from an interrupted sync (${stage})`,
    );
  }
  return stages;
}

export function registerProject(
  proj: PackProject,
  packDir: string,
  ws: Workspace,
  state: WorkspaceState,
  packName: string,
  progress: AddProgress,
): RegisteredProject {
  const { name, src, dest } = projectPaths(proj, packDir, ws);
  assertProjectOwnership(name, packName, state, dest);
  const backups = join(ws.farmslotDir, PACK_SYNC_BACKUPS, name);
  // A sync interrupted after deleting the tree left the installed copy at pack defaults and the
  // operator's files only in its stage: put them back before anything below reads the tree.
  const interrupted = replayInterruptedStages(backups, dest, name, progress);
  // Read before the replace: operator worker runner/model choices outlive it (planProjectJson).
  const installedJson = planProjectJson(proj, src, dest, ws, progress.info);
  // Snapshot operator-added files (filled fixture secrets etc.) — the pack
  // ships only .sample templates, so the real files exist only here and would
  // be lost by the full-replace. Capture content + mode (secrets are 0600).
  const preserved = operatorAddedFiles(dest, src).map((rel) => ({
    rel,
    content: readFileSync(join(dest, rel)),
    mode: statSync(join(dest, rel)).mode,
  }));
  // Restoring writes through the new pack copy: a link there would send the bytes elsewhere.
  for (const { rel } of preserved) {
    const collision = pathCollision(src, rel);
    if (collision) {
      throw new AddError(
        `pack ${packName} now ships ${collision} where projects/${name} keeps the operator file ${rel}; move that file aside, then re-add`,
      );
    }
  }
  // Full replace: packs own their project dirs — files deleted from the pack
  // must disappear here too, not survive as stale hooks/fixtures. Farm-owned
  // dirs are not pack content: the run task root holds every run's retained
  // task inputs and evidence, and learnings are curated by hand. They stay in
  // place; a pack copy of the task root is always skipped, and one of the
  // learnings whenever the project already has its own.
  const keepFarmDirs = keepsFarmDirs(dest);
  const keptLearnings =
    keepFarmDirs && lstatSync(join(dest, LEARNINGS_DIR), { throwIfNoEntry: false }) !== undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // The preserved files are deleted with the rest of the tree below. Build a complete copy in a
  // private temp dir first, and publish it into `*-preserved` atomically only right before the
  // destructive delete begins so an incomplete stage can never overwrite an intact original.
  let staging: string | undefined;
  if (keepFarmDirs) {
    let stagingTmp: string | undefined;
    const staged = [...preserved, ...installedJson.stage];
    if (staged.length > 0) {
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      stagingTmp = join(backups, `.${stamp}-${randomUUID()}-staging`);
      mkdirSync(stagingTmp, { mode: 0o700 });
    }
    try {
      if (stagingTmp) {
        for (const file of staged) {
          const to = join(stagingTmp, file.rel);
          mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
          writeFileAtomic(to, file.content, file.mode);
        }
      }
      // Anything else the replace would overwrite or delete (a local edit, or a file the pack does
      // not ship) is copied aside first, so a pack sync never loses it outright.
      const lost = filesPackReplaces(
        dest,
        src,
        (rel) => (rel === 'project.json' ? installedJson.content : readFileSync(join(src, rel))),
        new Set(preserved.map((file) => file.rel)),
      );
      if (lost.length > 0) {
        const backup = join(ws.farmslotDir, PACK_SYNC_BACKUPS, name, stamp);
        for (const rel of lost) {
          const from = join(dest, rel);
          const to = join(backup, rel);
          mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
          // A link is kept as a link: copying would follow it (a dir, or nothing when it dangles).
          if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to);
          else cpSync(from, to);
        }
        progress.info(
          `backed up ${lost.length} file(s) the pack sync replaced or removed in projects/${name} to ${PACK_SYNC_BACKUPS}/${name}/${stamp}`,
        );
      }
      if (stagingTmp) {
        const published = join(backups, `${stamp}-${randomUUID().slice(0, 8)}${PRESERVED_STAGE}`);
        renameSync(stagingTmp, published);
        stagingTmp = undefined;
        staging = published;
      }
    } finally {
      if (stagingTmp) rmSync(stagingTmp, { recursive: true, force: true });
    }
    for (const entry of readdirSync(dest)) {
      if (!FARM_DIRS.includes(entry)) rmSync(join(dest, entry), { recursive: true, force: true });
    }
  } else {
    rmSync(dest, { recursive: true, force: true });
  }
  const packTaskRoot = join(src, ORCHESTRATOR_TASK_DIR);
  if (lstatSync(packTaskRoot, { throwIfNoEntry: false })) {
    progress.info(
      `skipped projects/${name}/${ORCHESTRATOR_TASK_DIR} in the pack: it is the gateway's run task folder`,
    );
  }
  const packLearnings = join(src, LEARNINGS_DIR);
  const skipPackLearnings =
    keptLearnings && lstatSync(packLearnings, { throwIfNoEntry: false }) !== undefined;
  if (skipPackLearnings) {
    progress.info(
      `kept projects/${name}/${LEARNINGS_DIR}: the pack's copy does not replace curated learnings`,
    );
  }
  cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => source !== packTaskRoot && !(skipPackLearnings && source === packLearnings),
  });
  // Restore preserved operator files on top of the fresh pack copy.
  for (const file of preserved) {
    const target = join(dest, file.rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, file.content, file.mode);
  }
  const projectJsonPath = join(dest, 'project.json');
  installProjectJson(projectJsonPath, installedJson.content, `pack ${packName}`);
  for (const stage of [...(staging ? [staging] : []), ...interrupted]) {
    retirePreservedStage(stage);
  }
  if (preserved.length > 0) {
    progress.info(`preserved ${preserved.length} operator file(s) in projects/${name}`);
  }

  const projectJson = JSON.parse(readFileSync(projectJsonPath, 'utf-8')) as {
    repo_url?: string;
    default_branch?: string;
    paths?: { runtime_dir?: string };
    hooks?: { preflight?: string };
  };
  if (!projectJson.repo_url) {
    throw new AddError(
      `project '${name}' has no repo_url (set it in project.json or as repo_url in pack.json)`,
    );
  }
  progress.step({ label: `project ${name} registered`, detail: dest });
  return {
    name,
    short: projectShortName(proj),
    platform: proj.platform,
    repoUrl: projectJson.repo_url,
    defaultBranch: projectJson.default_branch ?? 'main',
    runtimeDir: projectJson.paths?.runtime_dir ?? '.agent',
    preflight: projectJson.hooks?.preflight,
    slots: proj.slots,
  };
}

/** Prepare checks out the default branch; refuse a clone that cannot (e.g. --single-branch). */
function assertDefaultBranchCheckable(repoPath: string, defaultBranch: string): void {
  const result = spawnSync('sh', ['-c', defaultBranchProbeCommand(repoPath, defaultBranch)], {
    encoding: 'utf-8',
  });
  const probe = readDefaultBranchProbe(
    { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.status ?? 1 },
    defaultBranch,
  );
  // Onboarding must prove the repo can prepare, so an unreadable repo refuses too.
  if (!probe.readable) throw new AddError(`cannot read slot repo ${repoPath}: ${probe.error}`);
  if (probe.blocker) throw new AddError(`slot repo ${repoPath}: ${probe.blocker}`);
}

function cloneSlotRepo(
  repoUrl: string,
  repoPath: string,
  defaultBranch: string,
  progress: AddProgress,
  reference?: string,
): void {
  const stdio = childStdio(progress);
  if (!isAbsolute(repoUrl) && !isGitUrl(repoUrl) && !repoUrl.startsWith('file://')) {
    throw new AddError(
      `repo_url must be an absolute path or git URL, got '${repoUrl}' — relative paths would clone from an undefined location`,
    );
  }
  // file:// keeps --filter working for local sources (plain paths bypass the transport).
  const url = isAbsolute(repoUrl) ? `file://${repoUrl}` : repoUrl;
  if (existsSync(join(repoPath, '.git'))) {
    // The clone must still track what the pack declares — a repo_url change
    // with a leftover old clone would validate the wrong codebase.
    const origin = gitOriginUrl(repoPath);
    if (!sameRepoUrl(origin, url) && !sameRepoUrl(origin, repoUrl)) {
      throw new AddError(
        `slot repo ${repoPath} tracks ${origin || '(no origin remote)'}, but the pack declares ${repoUrl} — move or remove the old clone, then re-run project add`,
      );
    }
    assertDefaultBranchCheckable(repoPath, defaultBranch);
    progress.info(`repo exists: ${repoPath}`);
    return;
  }
  if (reference && isShallowRepo(reference)) {
    // Git cannot borrow objects from a shallow checkout: --reference-if-able skips it and the
    // clone silently becomes a full, non-blobless clone. A blobless clone is faster and smaller.
    progress.info(`reference ${reference} is a shallow clone; cloning blobless instead`);
  } else if (reference) {
    // Borrow objects from the local checkout, then copy them in: a full, independent clone
    // without network cost and without sharing that checkout's worktree branch locks.
    run(
      'git',
      ['clone', '--quiet', '--reference-if-able', reference, '--dissociate', url, repoPath],
      { cwd: '/', stdio },
    );
    assertDefaultBranchCheckable(repoPath, defaultBranch);
    progress.step({ label: `repo cloned (reference ${reference})`, detail: repoPath });
    return;
  }
  run('git', ['clone', '--quiet', '--filter=blob:none', url, repoPath], { cwd: '/', stdio });
  assertDefaultBranchCheckable(repoPath, defaultBranch);
  progress.step({ label: `repo cloned (blobless)`, detail: repoPath });
}

/** Repo URL a pack project declares: pack.json's override, else the pack's project.json. */
function declaredRepoUrl(proj: PackProject, packDir: string, ws: Workspace): string | undefined {
  if (proj.repo_url) return expandPackVars(proj.repo_url, { workspace: ws.root });
  const projectJson = JSON.parse(
    readFileSync(join(packDir, proj.dir, 'project.json'), 'utf-8'),
  ) as {
    repo_url?: string;
  };
  return projectJson.repo_url;
}

function sameRepo(origin: string, repoUrl: string): boolean {
  const url = isAbsolute(repoUrl) ? `file://${repoUrl}` : repoUrl;
  return sameRepoUrl(origin, repoUrl) || sameRepoUrl(origin, url);
}

/**
 * Map each `--adopt` checkout to the pack project whose repo_url its origin tracks.
 * Runs before any mutation so a wrong directory never half-registers a pack.
 */
export function matchAdoptedCheckouts(
  dirs: string[],
  pack: PackJson,
  packDir: string,
  ws: Workspace,
  pool: { machine: string; slots: Array<{ id: string; repo?: string }> },
): Map<string, string> {
  const adopted = new Map<string, string>();
  for (const raw of dirs) {
    if (!existsSync(join(resolve(raw), '.git'))) {
      throw new AddError(`--adopt ${resolve(raw)}: not a git checkout`);
    }
    // Canonical, so the same checkout reached through a symlink is one checkout.
    const dir = realpathSync(resolve(raw));
    const origin = gitOriginUrl(dir);
    const matches = pack.projects.filter((proj) => {
      const repoUrl = declaredRepoUrl(proj, packDir, ws);
      return repoUrl !== undefined && origin !== '' && sameRepo(origin, repoUrl);
    });
    if (matches.length !== 1) {
      throw new AddError(
        `--adopt ${dir}: origin ${origin || '(none)'} matches ${matches.length === 0 ? 'no project' : 'several projects'} in pack ${pack.name} (${pack.projects.map((proj) => `${projectName(proj)}: ${declaredRepoUrl(proj, packDir, ws) ?? 'no repo_url'}`).join(', ')})`,
      );
    }
    const name = projectName(matches[0]);
    if (adopted.has(name)) {
      throw new AddError(`--adopt: both ${adopted.get(name)} and ${dir} track project ${name}`);
    }
    const slotId = `${pool.machine}-${projectShortName(matches[0])}-1`;
    const current = pool.slots.find((slot) => slot.id === slotId)?.repo;
    // A re-add of an already adopted checkout keeps the takeover made the first time.
    const alreadyAdopted =
      current !== undefined && existsSync(current) && realpathSync(current) === dir;
    if (!alreadyAdopted) assertTakeoverSafe(dir, slotId, pool);
    adopted.set(name, dir);
  }
  return adopted;
}

/** Full-repo listings (`ls-files -v` on a large monorepo) outgrow spawnSync's 1 MiB default. */
const GIT_OUTPUT = { encoding: 'utf-8', maxBuffer: 128 * 1024 * 1024 } as const;
function gitLines(dir: string, args: string[]): string[] {
  const result = spawnSync('git', ['-C', dir, ...args], GIT_OUTPUT);
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? `exited ${result.status}: ${result.stderr.trim()}`;
    throw new AddError(`git -C ${dir} ${args.join(' ')} failed: ${reason}`);
  }
  return result.stdout.split('\n').filter(Boolean);
}

/**
 * An adopted checkout becomes a slot repo: prepare and recycle check out, reset and clean it.
 * Take it over only when nothing in it can be lost and nothing else uses it: a primary worktree
 * with no linked worktrees, no uncommitted or untracked files, no stashes, no local commits
 * (on a branch or a detached HEAD) missing from every remote, no skip-worktree or
 * assume-unchanged paths, and no other slot pointing at it.
 */
export function assertTakeoverSafe(
  dir: string,
  slotId: string,
  pool: { slots: Array<{ id: string; repo?: string }> },
): void {
  const refuse = (reason: string): never => {
    throw new AddError(
      `--adopt ${dir}: ${reason}. Adoption hands the checkout to the slot lifecycle, which resets it; resolve this or use --reference ${dir} to clone from it instead`,
    );
  };
  if (!lstatSync(join(dir, '.git')).isDirectory()) {
    refuse('it is a linked worktree or submodule, not a primary checkout');
  }
  const worktrees = gitLines(dir, ['worktree', 'list', '--porcelain']).filter((line) =>
    line.startsWith('worktree '),
  );
  if (worktrees.length > 1)
    refuse(`${worktrees.length - 1} linked worktree(s) use this repository`);
  const changes = gitLines(dir, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (changes.length > 0) {
    refuse(`${changes.length} uncommitted or untracked path(s), e.g. ${changes[0].slice(3)}`);
  }
  if (gitLines(dir, ['stash', 'list']).length > 0) refuse('it has stashed changes');
  const unpushed = gitLines(dir, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads',
  ]).filter(
    (branch) =>
      gitLines(dir, ['rev-list', '--max-count=1', branch, '--not', '--remotes']).length > 0,
  );
  if (unpushed.length > 0) refuse(`local commits on ${unpushed.join(', ')} are on no remote`);
  // A detached HEAD's commits sit on no branch, so the branch walk above cannot see them.
  const head = spawnSync('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (
    head.status === 0 &&
    gitLines(dir, ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes']).length > 0
  ) {
    refuse('the commit checked out at HEAD is on no remote');
  }
  // Prepare clears these index flags before its hard reset, so edits they hide would be lost.
  const hidden = gitLines(dir, ['ls-files', '-v']).filter(
    (line) => line[0] === 'S' || line[0] !== line[0].toUpperCase(),
  );
  if (hidden.length > 0) {
    refuse(
      `${hidden.length} path(s) are marked skip-worktree or assume-unchanged, e.g. ${hidden[0].slice(2)}`,
    );
  }
  const other = pool.slots.find(
    (slot) =>
      slot.id !== slotId &&
      slot.repo !== undefined &&
      existsSync(slot.repo) &&
      realpathSync(slot.repo) === dir,
  );
  if (other) refuse(`slot ${other.id} already uses it`);
}

/** Copy missing required files from their samples; existing files are never touched. */
function scaffoldProjectFiles(name: string, ws: Workspace, progress: AddProgress): void {
  const projectDir = join(ws.projectsDir, name);
  const config = JSON.parse(readFileSync(join(projectDir, 'project.json'), 'utf-8')) as {
    requires?: unknown;
  };
  const { requires } = parseProjectRequires(config.requires);
  if (!requires) return;
  const { created, existing } = scaffoldRequiredFiles(projectDir, requires);
  for (const file of created)
    progress.step({ label: `scaffolded ${name} file from sample`, detail: file });
  if (existing.length > 0) {
    progress.info(`kept ${existing.length} existing required file(s) in projects/${name}`);
  }
}

function numericResourcePort(
  slot: { resources?: Record<string, Record<string, unknown>> } | undefined,
  resource: string,
  field = 'port',
): number | null {
  const port = slot?.resources?.[resource]?.[field];
  return typeof port === 'number' ? port : null;
}

function isSlotDisabled(slot: { enabled?: boolean; mode?: string } | undefined): boolean {
  if (!slot) return false;
  const mode =
    slot.mode === 'dispatch' || slot.mode === 'custom' || slot.mode === 'disabled'
      ? slot.mode
      : undefined;
  return effectiveSlotMode({ enabled: slot.enabled, mode }) === 'disabled';
}

function writeBaselineRuntimeContext(
  ws: Workspace,
  registered: RegisteredProject,
  slotId: string,
  machine: string,
  repoPath: string,
  gatewayPort: number | null,
  metroPort: number | null,
  progress: AddProgress,
): void {
  const writer = join(ws.farmslotDir, 'scripts', 'write-runtime-context.sh');
  if (!existsSync(writer)) return;
  const runtimeContextPath = join(repoPath, registered.runtimeDir, 'agentic-runtime.json');
  if (existsSync(runtimeContextPath)) {
    progress.info(`slot ${slotId} runtime context preserved`);
    return;
  }
  const args = [
    writer,
    '--repo',
    repoPath,
    '--project',
    registered.name,
    '--slot-id',
    slotId,
    '--machine',
    machine,
    '--runtime-owner',
    'farmslot',
    '--platform',
    registered.platform,
    '--runtime-dir',
    registered.runtimeDir,
    '--strict',
    'true',
  ];
  if (gatewayPort !== null) {
    const value = String(gatewayPort);
    args.push('--watcher-port', value, '--dev-server-port', value);
  }
  if (metroPort !== null) {
    args.push('--metro-port', String(metroPort));
  }
  run('bash', args, { cwd: ws.farmslotDir, stdio: childStdio(progress) });
  progress.step({ label: `slot ${slotId} runtime context wrote`, detail: registered.runtimeDir });
}

export interface AddResult {
  pack: PackJson;
  action: 'add' | 'noop' | 'repair';
  slots: string[];
  /** Per-project install failures (resilient add continued past them); empty = clean. */
  failures: string[];
  /** True when setup/build/preflight were intentionally deferred. */
  deferredSetup: boolean;
}

/**
 * Re-copy a pack's project dirs into the workspace (no slot work). Used by
 * `farmslot update` so content-only pack changes (hooks, fixtures, templates)
 * are applied when the hash is stamped; structural gaps (new slots/repos) are
 * caught by findMissingState on the next `project add`.
 */
export function syncPackProjects(
  pack: PackJson,
  packDir: string,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
): void {
  for (const proj of pack.projects) {
    registerProject(proj, packDir, ws, state, pack.name, progress);
  }
}

/** Read an already-registered project's metadata without re-copying the pack dir. */
function readRegisteredProject(proj: PackProject, ws: Workspace): RegisteredProject {
  const name = projectName(proj);
  const projectJsonPath = join(ws.projectsDir, name, 'project.json');
  const projectJson = JSON.parse(readFileSync(projectJsonPath, 'utf-8')) as {
    repo_url?: string;
    default_branch?: string;
    paths?: { runtime_dir?: string };
    hooks?: { preflight?: string };
  };
  return {
    name,
    short: projectShortName(proj),
    platform: proj.platform,
    repoUrl: projectJson.repo_url ?? '',
    defaultBranch: projectJson.default_branch ?? 'main',
    runtimeDir: projectJson.paths?.runtime_dir ?? '.agent',
    preflight: projectJson.hooks?.preflight,
    slots: proj.slots,
  };
}

/**
 * Verify-only check for an unchanged pack: list anything missing that the add
 * pipeline would have created. Empty list = true no-op; anything missing
 * escalates the run to a repair.
 */
export function findMissingState(
  pack: PackJson,
  pool: {
    machine: string;
    slots: Array<{ id: string; repo?: string; resources?: Record<string, unknown> }>;
  },
  ws: { projectsDir: string; reposDir: string },
): string[] {
  const missing: string[] = [];
  const slots = new Map(pool.slots.map((s) => [s.id, s]));
  for (const proj of pack.projects) {
    const name = projectName(proj);
    const short = projectShortName(proj);
    if (!existsSync(join(ws.projectsDir, name, 'project.json'))) {
      missing.push(`project ${name} not registered`);
    }
    for (let n = 1; n <= proj.slots; n++) {
      const slotId = `${pool.machine}-${short}-${n}`;
      const slot = slots.get(slotId);
      if (!slot) missing.push(`slot ${slotId} not in pool`);
      // Slots created before platform defaults existed lack their device/browser
      // resource forever (registerSlot preserves user edits) — escalate so the
      // repair path can backfill.
      if (slot) {
        for (const key of platformResourceKeys(proj.platform)) {
          if (!slot.resources?.[key]) missing.push(`slot ${slotId} missing ${key} resource`);
        }
      }
      // Respect an operator-repointed slot repo: check the pool's actual path,
      // not the derived default — otherwise every re-add re-clones an orphan.
      const repoPath = slot?.repo ?? join(ws.reposDir, `${short}-${n}`);
      if (!existsSync(join(repoPath, '.git'))) {
        missing.push(`repo ${short}-${n} missing`);
      }
    }
  }
  return missing;
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

function filterPackProjects(pack: PackJson, selectors: string[] | undefined): PackJson {
  const requested = selectors?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (requested.length === 0) return pack;
  const wanted = new Set(requested);
  const projects = pack.projects.filter((proj) => {
    const name = projectName(proj);
    const short = projectShortName(proj);
    return wanted.has(name) || wanted.has(short) || wanted.has(proj.dir);
  });
  if (projects.length === 0) {
    throw new AddError(
      `no projects matched ${requested.join(', ')} (available: ${pack.projects.map(projectName).join(', ')})`,
    );
  }
  return { ...pack, projects };
}

function lifecycleEnvironment(ws: Workspace, state: WorkspaceState): Record<string, string> {
  const paths = resolveFarmPaths({ role: 'gateway', checkoutRoot: ws.farmslotDir });
  return {
    FARMSLOT_HOME: paths.home,
    FARMSLOT_POOL_DIR: workspacePoolDir(ws, state),
    FARMSLOT_PROJECTS_DIR: paths.projects,
  };
}

/** One add at a time per workspace: state.json and the pool are read, changed and rewritten. */
export function projectAdd(
  source: string,
  ws: Workspace,
  progress: AddProgress,
  options: ProjectAddOptions = {},
): AddResult {
  return withWorkspaceLock(ws, () => projectAddLocked(source, ws, progress, options));
}

function projectAddLocked(
  source: string,
  ws: Workspace,
  progress: AddProgress,
  options: ProjectAddOptions,
): AddResult {
  let state = readState(ws);
  if (!state) {
    // Any initialized FARMSLOT_HOME or workspace can take packs; install.sh is not required.
    state = initWorkspaceState(ws, { source: { mode: 'local', path: ws.farmslotDir } }).state;
    progress.step({ label: 'workspace state initialized', detail: ws.statePath });
  }

  const packDir = resolvePackSource(source, ws, childStdio(progress));
  const { pack, errors } = validatePackDir(packDir, workspacePoolDir(ws, state));
  if (!pack) {
    throw new AddError(`invalid pack at ${packDir}:\n  - ${errors.join('\n  - ')}`);
  }
  const filteredPack = filterPackProjects(pack, options.projects);
  const slotSizing = resolveProjectSlotSizing(
    filteredPack.projects,
    { slots: options.slots, activeSlots: options.activeSlots },
    (message) => new AddError(message),
  );
  const selectedPack: PackJson = {
    ...filteredPack,
    projects: filteredPack.projects.map((proj) => {
      const sizing = slotSizing.get(projectName(proj));
      return sizing ? { ...proj, slots: sizing.slots } : proj;
    }),
  };
  const reference = options.reference ? resolve(options.reference) : undefined;
  if (reference && !existsSync(join(reference, '.git'))) {
    throw new AddError(`--reference ${reference}: not a git checkout`);
  }
  const hash = hashPackDir(packDir);
  let action = decideAddAction(state.packs[pack.name]?.hash, hash);

  const poolPath = workspacePoolFile(ws, state);
  const pool = readPool(poolPath);
  const adopted = matchAdoptedCheckouts(options.adopt ?? [], selectedPack, packDir, ws, pool);

  // An unchanged pack is verify-only — one-time setup must not rerun. Anything
  // missing (deleted repo, edited pool, lost project dir) escalates to repair.
  if (action === 'noop') {
    const missing = findMissingState(selectedPack, pool, ws);
    for (const proj of selectedPack.projects) {
      const dir = adopted.get(projectName(proj));
      const slot = pool.slots.find((s) => s.id === `${pool.machine}-${projectShortName(proj)}-1`);
      if (dir && slot?.repo !== dir) missing.push(`slot ${projectShortName(proj)}-1 not adopted`);
    }
    if (missing.length > 0) {
      progress.info(`pack unchanged but state incomplete — repairing: ${missing.join('; ')}`);
      action = 'repair';
    }
  }
  const mutate = action !== 'noop';
  progress.step({
    label: `pack ${pack.name} validated`,
    detail: `${packDir} (${action}${options.noSetup ? ', setup deferred' : ''})`,
  });

  // Ownership is authoritative against the PRE-claim state — the claim below
  // would make every project look owned and disarm the unowned-dir guard.
  if (mutate) {
    for (const proj of selectedPack.projects) {
      const name = projectName(proj);
      assertProjectOwnership(name, pack.name, state, join(ws.projectsDir, name));
    }
  }

  // Claim ownership BEFORE mutating: a failed add must leave a state where the
  // re-run repairs (empty hash never matches → repair) instead of rejecting the
  // half-created project dirs as unowned.
  let claimedState = state;
  if (mutate) {
    claimedState = {
      ...state,
      packs: {
        ...state.packs,
        [pack.name]: {
          source: isGitUrl(source) ? source : resolve(source),
          hash: '',
          projects: uniqueStrings([
            ...(state.packs[pack.name]?.projects ?? []),
            ...selectedPack.projects.map(projectName),
          ]),
          slots: state.packs[pack.name]?.slots ?? [],
        },
      },
    };
    writeState(ws, claimedState);
  }

  if (mutate) runPackHook(pack, 'pre_add', packDir, ws, progress);

  // Resilient install: a failure building one project's slots (e.g. the iOS
  // mobile build on a machine without Xcode) must NOT block the remaining
  // projects in the pack. Failures are collected per project, surfaced at the
  // end, and left for the repair path to retry — they never abort the pack.
  const projects = selectedPack.projects.map(projectName);
  const allSlots = selectedPack.projects.flatMap((proj) => {
    const short = projectShortName(proj);
    return Array.from({ length: proj.slots }, (_, i) => `${pool.machine}-${short}-${i + 1}`);
  });
  const failures: string[] = [];

  // Slot-id ownership conflicts are config errors the resilient loop must NOT
  // swallow as a per-project failure (repair can't heal them) — fail fast here,
  // before any mutation, so they abort the whole add with a clear message.
  for (const proj of selectedPack.projects) {
    const name = projectName(proj);
    const short = projectShortName(proj);
    for (let n = 1; n <= proj.slots; n++) {
      const slotId = `${pool.machine}-${short}-${n}`;
      const existing = pool.slots.find((s) => s.id === slotId);
      if (existing && existing.project !== name) {
        throw new AddError(
          `slot ${slotId} already belongs to ${existing.project ? `project '${existing.project}'` : 'an operator-defined slot (no project field)'} — set a distinct 'short' in pack.json or remove the conflicting slot`,
        );
      }
    }
  }

  for (const proj of selectedPack.projects) {
    const projName = projectName(proj);
    try {
      if (!mutate) {
        const repaired = repairRegisteredProjectLinks(proj, packDir, ws, state, pack.name);
        if (repaired) progress.info(`restored ${repaired} relative pack link(s) in ${projName}`);
      }
      const registered = mutate
        ? registerProject(proj, packDir, ws, claimedState, pack.name, progress)
        : readRegisteredProject(proj, ws);
      // Before fixture sync, so slots receive the scaffolded files.
      scaffoldProjectFiles(registered.name, ws, progress);
      const adoptedRepo = adopted.get(registered.name);
      const activeSlots = slotSizing.get(registered.name)?.activeSlots ?? registered.slots;

      for (let n = 1; n <= registered.slots; n++) {
        const slotId = `${pool.machine}-${registered.short}-${n}`;
        const session = `${registered.short}-${n}`;
        const slotInitiallyDisabled = n > activeSlots;

        // Conflicts were already rejected by the pre-pass above; here `existing`
        // is this project's own slot (re-add/repair) or absent.
        const existing = pool.slots.find((s) => s.id === slotId);
        // Honor an operator-repointed slot repo; default for new slots.
        const adopting = n === 1 ? adoptedRepo : undefined;
        if (adopting && existing && existing.repo !== adopting) {
          throw new AddError(
            `slot ${slotId} already uses ${existing.repo} — remove that slot from the pool before adopting ${adopting}`,
          );
        }
        const repoPath =
          adopting ?? existing?.repo ?? join(ws.reposDir, `${registered.short}-${n}`);

        // An unchanged pack is verified too: a slot repo narrowed after it was added
        // still cannot prepare.
        if (!mutate) assertDefaultBranchCheckable(repoPath, registered.defaultBranch);
        if (mutate) {
          if (adopting) {
            const origin = gitOriginUrl(adopting);
            if (!sameRepo(origin, registered.repoUrl)) {
              throw new AddError(
                `--adopt ${adopting} tracks ${origin || '(no origin remote)'}, but ${registered.name} declares ${registered.repoUrl}`,
              );
            }
            assertDefaultBranchCheckable(adopting, registered.defaultBranch);
            progress.step({
              label: `repo adopted (now owned by slot ${slotId}; keep personal work in another clone)`,
              detail: adopting,
            });
          } else {
            cloneSlotRepo(
              registered.repoUrl,
              repoPath,
              registered.defaultBranch,
              progress,
              reference ?? adoptedRepo,
            );
          }

          const added = registerSlot(pool, {
            id: slotId,
            project: registered.name,
            platform: registered.platform,
            ...(slotInitiallyDisabled ? { enabled: false } : {}),
            repo: repoPath,
            session,
            branch: registered.defaultBranch,
            resources: {
              'dev-server': defaultDevServerResource(pool),
              ...defaultResources(registered.platform, registered.short, n, pool),
            },
          });
          if (added) {
            writePool(poolPath, pool);
            progress.step({
              label: slotInitiallyDisabled
                ? `slot ${slotId} registered (disabled)`
                : `slot ${slotId} registered`,
              detail: state.pool_file,
            });
          } else if (existing) {
            // Backfill platform resources missing on slots created before
            // defaultResources existed. Merge-only: user-edited values win.
            const metroPort = backfillMetroPort(pool, existing);
            const defaults = defaultResources(registered.platform, registered.short, n, pool);
            const backfill = Object.fromEntries(
              Object.entries(defaults).filter(([key]) => !existing.resources?.[key]),
            );
            if (Object.keys(backfill).length > 0 || metroPort !== null) {
              existing.resources = { ...backfill, ...existing.resources };
              writePool(poolPath, pool);
              progress.step({
                label: `slot ${slotId} resources backfilled`,
                detail: [
                  ...(metroPort === null ? [] : ['dev-server.metro_port']),
                  ...Object.keys(backfill),
                ].join(', '),
              });
            } else {
              progress.info(`slot ${slotId} already in pool — left untouched`);
            }
          }

          const slot = pool.slots.find((s) => s.id === slotId);
          if (isSlotDisabled(slot)) {
            writeBaselineRuntimeContext(
              ws,
              registered,
              slotId,
              pool.machine,
              repoPath,
              numericResourcePort(slot, 'dev-server'),
              numericResourcePort(slot, 'dev-server', 'metro_port'),
              progress,
            );
            progress.info(`slot ${slotId} disabled — skipped fixtures/setup/preflight`);
          } else {
            // Existing lifecycle scripts own fixtures and hook expansion; never
            // reimplement them. `--no-setup` stops before build/preflight so teams
            // can register farms quickly and prepare one project later.
            run('bash', ['scripts/sync-fixtures.sh', '--slot', slotId], {
              cwd: ws.farmslotDir,
              env: lifecycleEnvironment(ws, state),
              stdio: childStdio(progress),
            });
            progress.step({ label: `slot ${slotId} fixtures synced` });
            writeBaselineRuntimeContext(
              ws,
              registered,
              slotId,
              pool.machine,
              repoPath,
              numericResourcePort(slot, 'dev-server'),
              numericResourcePort(slot, 'dev-server', 'metro_port'),
              progress,
            );
            if (options.noSetup) {
              progress.info(`slot ${slotId} setup/preflight deferred (--no-setup)`);
            } else {
              run('bash', ['scripts/setup-slot.sh', slotId, registered.defaultBranch], {
                cwd: ws.farmslotDir,
                env: lifecycleEnvironment(ws, state),
                stdio: childStdio(progress),
              });
              progress.step({ label: `slot ${slotId} setup complete` });

              if (registered.preflight) {
                run('bash', ['scripts/run-project-hook.sh', slotId, 'preflight'], {
                  cwd: ws.farmslotDir,
                  env: lifecycleEnvironment(ws, state),
                  stdio: childStdio(progress),
                });
                progress.step({ label: `slot ${slotId} preflight hook ran` });
              }
            }
          }
        }

        const currentSlot = pool.slots.find((s) => s.id === slotId);
        if (!options.noSetup && !isSlotDisabled(currentSlot)) {
          run('bash', ['scripts/preflight-slot.sh', slotId], {
            cwd: ws.farmslotDir,
            env: lifecycleEnvironment(ws, state),
            stdio: childStdio(progress),
          });
          progress.step({ label: `slot ${slotId} validated (preflight + health)` });
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // failures[] feeds a one-line-per-project CLI summary — keep it scannable;
      // the full (possibly multi-line) error goes to progress.info below.
      failures.push(`${projName}: ${detail.split('\n')[0]}`);
      progress.info(`project ${projName} failed — continuing with remaining projects: ${detail}`);
    }
  }

  const fullPackSelected = selectedPack.projects.length === pack.projects.length;
  const completedFullPack = failures.length === 0 && !options.noSetup && fullPackSelected;
  const preserveCurrentHash = action === 'noop' && state.packs[pack.name]?.hash === hash;

  // Pack-level finalization assumes every project installed; skip it (and the
  // smoke gate) on a partial install so hooks never run against missing slots
  // and one project's failure doesn't fail the smoke check for the others.
  if (completedFullPack) {
    if (mutate) runPackHook(pack, 'post_add', packDir, ws, progress);
    if (pack.hooks?.smoke) {
      runPackHook(pack, 'smoke', packDir, ws, progress);
      progress.step({ label: `pack ${pack.name} smoke check passed` });
    }
  } else if (options.noSetup) {
    progress.info(
      `pack ${pack.name}: setup deferred — skipped post_add/smoke; run without --no-setup to build and validate slots`,
    );
  } else if (!fullPackSelected) {
    progress.info(
      `pack ${pack.name}: project subset installed — skipped post_add/smoke; remaining projects still need setup`,
    );
  } else {
    progress.info(
      `pack ${pack.name}: ${failures.length} project(s) failed — skipped post_add/smoke; re-run \`farmslot project add\` to retry the failed slots`,
    );
  }

  // Leave the content hash empty on a partial install so the next add is a full
  // repair (re-runs preflight for the failed slots) instead of a verify-only
  // no-op. A clean install stamps the real hash so re-runs stay verify-only.
  const newState: WorkspaceState = {
    ...claimedState,
    packs: {
      ...claimedState.packs,
      [pack.name]: {
        source: isGitUrl(source) ? source : resolve(source),
        hash: completedFullPack || preserveCurrentHash ? hash : '',
        projects: uniqueStrings([...(claimedState.packs[pack.name]?.projects ?? []), ...projects]),
        slots: uniqueStrings([...(claimedState.packs[pack.name]?.slots ?? []), ...allSlots]),
      },
    },
  };
  writeState(ws, newState);

  return {
    pack: selectedPack,
    action,
    slots: allSlots,
    failures,
    deferredSetup: Boolean(options.noSetup),
  };
}
