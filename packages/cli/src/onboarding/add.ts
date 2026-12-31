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

import {
  listPackOwnedEntries,
  packEntryLinkTarget,
} from '@farmslot/protocol/node/pack-portability';
import { ORCHESTRATOR_TASK_DIR, parseProjectRequires } from '@farmslot/slot-config';

import { gitOriginUrl } from './git-probe.js';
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
import { AddError, PackOperationError } from './pack-error.js';
import {
  FARM_DIRS,
  LEARNINGS_DIR,
  markProjectReplacing,
  type OverwritePolicy,
  type PackSnapshot,
  type ProjectResolution,
  readInstalledBase,
  readPackSnapshot,
  resolveProject,
  writeInstalledBase,
} from './pack-files.js';
import { withoutUrlCredentials } from './pack-source.js';
import {
  installStagedPack,
  nextOrigin,
  openStaging,
  type StagedPack,
  stagePackSource,
} from './pack-stage.js';
import {
  prepareSlotRepos,
  resolveCloneConcurrency,
  sameRepo,
  sameRepoUrl,
} from './parallel-clone.js';
import { platformResourceKeys, type PoolConfig, readPool } from './pool-config.js';
import {
  childStdio,
  installSlot,
  type RegisteredProject,
  run,
  scaffoldProjectFiles,
} from './slot-install.js';
import { resolveProjectSlotSizing } from './slot-sizing.js';
import {
  initWorkspaceState,
  type PackState,
  readState,
  withWorkspaceLockAsync,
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
  /** New slot repos cloned at once per project (default 3, `>= 1`). */
  cloneConcurrency?: number;
  /** Branch, tag or full commit id of a Git pack; recorded, and followed by later updates. */
  ref?: string;
  /** Content an accepted plan already fetched and validated. */
  staged?: StagedPack;
  /** Which local edits the pack may replace; default all, each backed up. */
  overwrite?: OverwritePolicy;
  /** Recorded for the update check; default keeps the previous choice, else off. */
  autoCheckUpdates?: boolean;
  /** How long to wait for another onboarding command's lock (default 10 minutes). */
  lockWaitMs?: number;
}

export { AddError, childStdio };

function hookEnv(ws: Workspace): Record<string, string> {
  return {
    FARMSLOT_WORKSPACE: ws.root,
    FARMSLOT_DIR: ws.farmslotDir,
    FARMSLOT_REPOS_DIR: ws.reposDir,
  };
}

export function runPackHook(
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
 * Refuse a project.json the pack ships as a link: checked on the pack copy before any stage, delete
 * or copy, and on the installed copy, which `content` then replaces instead of writing through.
 */
function guardProjectJson(path: string, packName: string, content?: Buffer): void {
  const shipped = lstatSync(path);
  if (shipped.isSymbolicLink()) throw new AddError(`pack ${packName} ships ${path} as a link`);
  if (content) writeFileAtomic(path, content, shipped.mode);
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

/** Resolution for a caller that has no installed base: the pack wins, settings and backups aside. */
function resolveWithoutBase(
  proj: PackProject,
  packDir: string,
  ws: Workspace,
  packName: string,
): ProjectResolution {
  const pack: PackJson = { name: packName, projects: [proj] };
  return resolveProject(proj, packDir, ws, undefined, readPackSnapshot(packDir, pack, ws));
}

function reportKeptSettings(
  name: string,
  { keptKeys }: ProjectResolution,
  progress: AddProgress,
): void {
  const nested = new Map<string, string[]>();
  for (const key of keptKeys) {
    const [top, ...rest] = key.split('.');
    nested.set(top, [...(nested.get(top) ?? []), ...(rest.length > 0 ? [rest.join('.')] : [])]);
  }
  for (const [top, keys] of nested) {
    const what = keys.length > 0 ? `${top} for ${keys.join(', ')}` : top;
    progress.info(
      `kept operator ${what} in projects/${name}/project.json: the pack ships different or no ${top}`,
    );
  }
}

/** Operator files to put back after the replace: content and mode, since secrets are 0600. */
function readPreserved(dest: string, rels: readonly string[]) {
  const files: Array<{ rel: string; content: Buffer; mode: number }> = [];
  const links: Array<{ rel: string; target: string }> = [];
  for (const rel of rels) {
    const file = join(dest, rel);
    if (lstatSync(file).isSymbolicLink()) links.push({ rel, target: readlinkSync(file) });
    else files.push({ rel, content: readFileSync(file), mode: statSync(file).mode });
  }
  return { files, links };
}

function replaceWithLink(file: string, target: string): void {
  rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true });
  symlinkSync(target, file);
}

/**
 * Finish what an interrupted sync left, before anything compares the project: put the operator's
 * staged files back and retire their stages.
 */
export function recoverInterruptedSync(name: string, ws: Workspace, progress: AddProgress): void {
  const backups = join(ws.farmslotDir, PACK_SYNC_BACKUPS, name);
  for (const stage of replayInterruptedStages(backups, join(ws.projectsDir, name), name, progress))
    retirePreservedStage(stage);
}

/** Restoring writes through the new pack copy: a link there would send the bytes elsewhere. */
function assertNoCollisions(
  preserved: ReadonlyArray<{ rel: string }>,
  src: string,
  name: string,
  packName: string,
): void {
  for (const { rel } of preserved) {
    const collision = pathCollision(src, rel);
    if (collision) {
      throw new AddError(
        `pack ${packName} now ships ${collision} where projects/${name} keeps the operator file ${rel}; move that file aside, then re-add`,
      );
    }
  }
}

/**
 * Before the replace deletes the tree: copy the operator's files into a private temp dir and
 * publish it as `*-preserved` atomically, so an incomplete stage never overwrites an intact
 * original, and back up whatever else the replace would lose. Returns the published stage.
 */
function stageBeforeReplace(
  { name, src, dest }: { name: string; src: string; dest: string },
  backups: string,
  staged: ReadonlyArray<{ rel: string; content: Buffer; mode: number }>,
  kept: Set<string>,
  projectJson: Buffer,
  progress: AddProgress,
): string | undefined {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let stagingTmp: string | undefined;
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
      (rel) => (rel === 'project.json' ? projectJson : readFileSync(join(src, rel))),
      kept,
    );
    if (lost.length > 0) {
      const backup = join(backups, stamp);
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
      return published;
    }
  } finally {
    if (stagingTmp) rmSync(stagingTmp, { recursive: true, force: true });
  }
  return undefined;
}

/** Copy the pack's project over `dest`, except the farm-owned directories `dest` keeps. */
function copyPackProject(
  { name, src, dest }: { name: string; src: string; dest: string },
  keptLearnings: boolean,
  progress: AddProgress,
): void {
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
}

export function registerProject(
  proj: PackProject,
  packDir: string,
  ws: Workspace,
  state: WorkspaceState,
  packName: string,
  progress: AddProgress,
  planned?: ProjectResolution,
): RegisteredProject {
  const { name, src, dest } = projectPaths(proj, packDir, ws);
  assertProjectOwnership(name, packName, state, dest);
  const backups = join(ws.farmslotDir, PACK_SYNC_BACKUPS, name);
  // A sync interrupted after deleting the tree left the installed copy at pack defaults and the
  // operator's files only in its stage: put them back before anything below reads the tree.
  const interrupted = replayInterruptedStages(backups, dest, name, progress);
  guardProjectJson(join(src, 'project.json'), packName);
  const resolution = planned ?? resolveWithoutBase(proj, packDir, ws, packName);
  reportKeptSettings(name, resolution, progress);
  const installedJson = {
    content: resolution.projectJson,
    // A customized copy joins the recovery stage, so an interrupted sync still keeps it.
    stage: resolution.customized
      ? [
          {
            rel: 'project.json',
            content: resolution.projectJson,
            mode: statSync(join(src, 'project.json')).mode,
          },
        ]
      : [],
  };
  // Snapshot operator-added files (filled fixture secrets etc.) — the pack
  // ships only .sample templates, so the real files exist only here and would
  // be lost by the full-replace. Capture content + mode (secrets are 0600).
  const { files: preserved, links: preservedLinks } = readPreserved(dest, [
    ...new Set([...operatorAddedFiles(dest, src), ...resolution.keep]),
  ]);
  assertNoCollisions(preserved, src, name, packName);
  // Full replace: packs own their project dirs — files deleted from the pack
  // must disappear here too, not survive as stale hooks/fixtures. Farm-owned
  // dirs are not pack content: the run task root holds every run's retained
  // task inputs and evidence, and learnings are curated by hand. They stay in
  // place; a pack copy of the task root is always skipped, and one of the
  // learnings whenever the project already has its own.
  const keepFarmDirs = keepsFarmDirs(dest);
  const keptLearnings =
    keepFarmDirs && lstatSync(join(dest, LEARNINGS_DIR), { throwIfNoEntry: false }) !== undefined;
  let staging: string | undefined;
  let finishReplacing = () => {};
  if (keepFarmDirs) {
    staging = stageBeforeReplace(
      { name, src, dest },
      backups,
      [...preserved, ...installedJson.stage],
      new Set(preserved.map((file) => file.rel)),
      installedJson.content,
      progress,
    );
    finishReplacing = markProjectReplacing(ws, name);
    for (const entry of readdirSync(dest)) {
      if (!FARM_DIRS.includes(entry)) rmSync(join(dest, entry), { recursive: true, force: true });
    }
  } else {
    rmSync(dest, { recursive: true, force: true });
  }
  copyPackProject({ name, src, dest }, keptLearnings, progress);
  // Restore preserved operator files on top of the fresh pack copy.
  for (const file of preserved) {
    const target = join(dest, file.rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, file.content, file.mode);
  }
  for (const { rel, target } of preservedLinks) replaceWithLink(join(dest, rel), target);
  for (const rel of resolution.drop) rmSync(join(dest, rel), { force: true });
  const projectJsonPath = join(dest, 'project.json');
  guardProjectJson(projectJsonPath, packName, installedJson.content);
  finishReplacing();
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
  resolutions?: ReadonlyMap<string, ProjectResolution>,
): void {
  for (const proj of pack.projects) {
    registerProject(
      proj,
      packDir,
      ws,
      state,
      pack.name,
      progress,
      resolutions?.get(projectName(proj)),
    );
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

export function filterPackProjects(pack: PackJson, selectors: string[] | undefined): PackJson {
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

/** One add at a time per workspace: state.json and the pool are read, changed and rewritten. */
export function projectAdd(
  source: string,
  ws: Workspace,
  progress: AddProgress,
  options: ProjectAddOptions = {},
): Promise<AddResult> {
  // A concurrent add waits its turn, then reads the state and pool that add wrote.
  return withWorkspaceLockAsync(ws, () => projectAddLocked(source, ws, progress, options), {
    lockWaitMs: options.lockWaitMs ?? 10 * 60 * 1000,
    onWait: progress.info,
  });
}

/** {@link projectAdd} for a caller that holds the workspace lock. */
export async function projectAddLocked(
  source: string,
  ws: Workspace,
  progress: AddProgress,
  options: ProjectAddOptions,
): Promise<AddResult> {
  if (options.staged) return addStagedPack(options.staged, ws, progress, options);
  const staging = openStaging();
  try {
    const ref = options.ref ?? recordedRef(readState(ws), source);
    const staged = stagePackSource(source, ref, ws, staging, childStdio(progress), progress.info);
    return await addStagedPack(staged, ws, progress, options);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** The ref an earlier install of the same repository follows. */
function recordedRef(state: WorkspaceState | null, source: string): string | undefined {
  return Object.values(state?.packs ?? {}).find((pack) =>
    sameRepoUrl(withoutUrlCredentials(pack.source), source),
  )?.origin?.ref;
}

/** Parse and validate a pack directory, or refuse with every validator message. */
export function requireValidPack(packDir: string, poolDir: string): PackJson {
  const { pack, errors } = validatePackDir(packDir, poolDir);
  if (!pack)
    throw new PackOperationError(
      'PACK_INVALID',
      `invalid pack at ${packDir}:\n  - ${errors.join('\n  - ')}`,
    );
  return pack;
}

/**
 * Compare the installed projects with new content. Reads the installed base, so it runs before the
 * staged content replaces the pack checkout.
 */
export function resolvePackProjects(
  projects: readonly PackProject[],
  staged: StagedPack,
  ws: Workspace,
  state: WorkspaceState,
  upstream: PackSnapshot,
  overwrite?: OverwritePolicy,
): Map<string, ProjectResolution> {
  const base = readInstalledBase(ws, upstream.pack.name, state.packs[upstream.pack.name]);
  return new Map(
    projects.map((proj) => [
      projectName(proj),
      resolveProject(proj, staged.dir, ws, base, upstream, overwrite),
    ]),
  );
}

/** What one add installs: the selected projects with their slot counts, and the checkouts to use. */
interface AddSelection {
  pack: PackJson;
  selected: PackJson;
  slotSizing: ReturnType<typeof resolveProjectSlotSizing>;
  reference?: string;
  adopted: Map<string, string>;
  slots: string[];
}

function selectProjects(
  packDir: string,
  ws: Workspace,
  state: WorkspaceState,
  pool: PoolConfig,
  options: ProjectAddOptions,
): AddSelection {
  const pack = requireValidPack(packDir, workspacePoolDir(ws, state));
  const filteredPack = filterPackProjects(pack, options.projects);
  const slotSizing = resolveProjectSlotSizing(
    filteredPack.projects,
    { slots: options.slots, activeSlots: options.activeSlots },
    (message) => new AddError(message),
  );
  const selected: PackJson = {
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
  return {
    pack,
    selected,
    slotSizing,
    reference,
    adopted: matchAdoptedCheckouts(options.adopt ?? [], selected, packDir, ws, pool),
    slots: selected.projects.flatMap((proj) => {
      const short = projectShortName(proj);
      return Array.from({ length: proj.slots }, (_, n) => `${pool.machine}-${short}-${n + 1}`);
    }),
  };
}

/**
 * An unchanged pack is verify-only: one-time setup must not rerun. Anything missing (deleted repo,
 * edited pool, lost project dir) escalates to repair.
 */
function chooseAddAction(
  { pack, selected, adopted }: AddSelection,
  hash: string,
  pool: PoolConfig,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
): AddResult['action'] {
  const action = decideAddAction(state.packs[pack.name]?.hash, hash);
  if (action !== 'noop') return action;
  const missing = findMissingState(selected, pool, ws);
  for (const proj of selected.projects) {
    const dir = adopted.get(projectName(proj));
    const slot = pool.slots.find((s) => s.id === `${pool.machine}-${projectShortName(proj)}-1`);
    if (dir && slot?.repo !== dir) missing.push(`slot ${projectShortName(proj)}-1 not adopted`);
  }
  if (missing.length === 0) return action;
  progress.info(`pack unchanged but state incomplete — repairing: ${missing.join('; ')}`);
  return 'repair';
}

/**
 * Slot-id ownership conflicts are config errors the resilient loop must NOT swallow as a
 * per-project failure (repair can't heal them): abort the whole add with a clear message.
 */
function assertSlotOwnership(pack: PackJson, pool: PoolConfig): void {
  for (const proj of pack.projects) {
    const name = projectName(proj);
    for (let n = 1; n <= proj.slots; n++) {
      const slotId = `${pool.machine}-${projectShortName(proj)}-${n}`;
      const existing = pool.slots.find((s) => s.id === slotId);
      if (existing && existing.project !== name) {
        throw new AddError(
          `slot ${slotId} already belongs to ${existing.project ? `project '${existing.project}'` : 'an operator-defined slot (no project field)'} — set a distinct 'short' in pack.json or remove the conflicting slot`,
        );
      }
    }
  }
}

/**
 * Claim ownership BEFORE mutating: a failed add must leave a state where the re-run repairs (empty
 * hash never matches → repair) instead of rejecting the half-created project dirs as unowned.
 */
function claimProjects(
  { pack, selected }: AddSelection,
  staged: StagedPack,
  ws: Workspace,
  state: WorkspaceState,
): WorkspaceState {
  const previous = state.packs[pack.name];
  const claimed: WorkspaceState = {
    ...state,
    packs: {
      ...state.packs,
      [pack.name]: {
        ...previous,
        source: staged.source,
        hash: '',
        projects: uniqueStrings([
          ...(previous?.projects ?? []),
          ...selected.projects.map(projectName),
        ]),
        slots: previous?.slots ?? [],
      },
    },
  };
  writeState(ws, claimed);
  return claimed;
}

/**
 * Pack-level finalization assumes every project installed; skip it (and the smoke gate) on a
 * partial install so hooks never run against missing slots and one project's failure doesn't fail
 * the smoke check for the others.
 */
function finishPack(
  pack: PackJson,
  packDir: string,
  ws: Workspace,
  progress: AddProgress,
  outcome: { mutate: boolean; noSetup: boolean; subset: boolean; failures: number },
): boolean {
  if (outcome.noSetup) {
    progress.info(
      `pack ${pack.name}: setup deferred — skipped post_add/smoke; run without --no-setup to build and validate slots`,
    );
    return false;
  }
  if (outcome.subset) {
    progress.info(
      `pack ${pack.name}: project subset installed — skipped post_add/smoke; remaining projects still need setup`,
    );
    return false;
  }
  if (outcome.failures > 0) {
    progress.info(
      `pack ${pack.name}: ${outcome.failures} project(s) failed — skipped post_add/smoke; re-run \`farmslot project add\` to retry the failed slots`,
    );
    return false;
  }
  if (outcome.mutate) runPackHook(pack, 'post_add', packDir, ws, progress);
  if (pack.hooks?.smoke) {
    runPackHook(pack, 'smoke', packDir, ws, progress);
    progress.step({ label: `pack ${pack.name} smoke check passed` });
  }
  return true;
}

function recordInstall(
  { pack, selected, slots }: AddSelection,
  origin: Pick<PackState, 'origin'>,
  ws: Workspace,
  claimedState: WorkspaceState,
  content: Pick<PackState, 'source' | 'hash'>,
): void {
  const claimed = claimedState.packs[pack.name];
  const entry: PackState = {
    ...origin,
    ...content,
    projects: uniqueStrings([...(claimed?.projects ?? []), ...selected.projects.map(projectName)]),
    slots: uniqueStrings([...(claimed?.slots ?? []), ...slots]),
  };
  writeState(ws, { ...claimedState, packs: { ...claimedState.packs, [pack.name]: entry } });
}

async function addStagedPack(
  staged: StagedPack,
  ws: Workspace,
  progress: AddProgress,
  options: ProjectAddOptions,
): Promise<AddResult> {
  const concurrency = resolveCloneConcurrency(
    options.cloneConcurrency,
    (message) => new AddError(message),
  );
  let state = readState(ws);
  if (!state) {
    // Any initialized FARMSLOT_HOME or workspace can take packs; install.sh is not required.
    state = initWorkspaceState(ws, { source: { mode: 'local', path: ws.farmslotDir } }).state;
    progress.step({ label: 'workspace state initialized', detail: ws.statePath });
  }
  const poolPath = workspacePoolFile(ws, state);
  const pool = readPool(poolPath);
  const selection = selectProjects(staged.dir, ws, state, pool, options);
  const { pack, selected } = selection;
  const hash = hashPackDir(staged.dir);
  const action = chooseAddAction(selection, hash, pool, ws, state, progress);
  const mutate = action !== 'noop';
  progress.step({
    label: `pack ${pack.name} validated`,
    detail: `${staged.checkout} (${action}${options.noSetup ? ', setup deferred' : ''})`,
  });

  // Checked against the PRE-claim state — the claim below would make every
  // project look owned and disarm the unowned-dir guard.
  for (const name of mutate ? selected.projects.map(projectName) : [])
    assertProjectOwnership(name, pack.name, state, join(ws.projectsDir, name));
  assertSlotOwnership(selected, pool);

  const upstream = readPackSnapshot(staged.dir, pack, ws);
  if (mutate)
    for (const proj of selected.projects) recoverInterruptedSync(projectName(proj), ws, progress);
  const resolutions = mutate
    ? resolvePackProjects(selected.projects, staged, ws, state, upstream, options.overwrite)
    : new Map<string, ProjectResolution>();
  installStagedPack(staged, ws, progress.info);
  const packDir = staged.checkout;
  const claimedState = mutate ? claimProjects(selection, staged, ws, state) : state;
  if (mutate) runPackHook(pack, 'pre_add', packDir, ws, progress);

  // Resilient install: a failure building one project's slots (e.g. the iOS
  // mobile build on a machine without Xcode) must NOT block the remaining
  // projects in the pack. Failures are collected per project, surfaced at the
  // end, and left for the repair path to retry — they never abort the pack.
  const failures: string[] = [];
  const synced = new Set<string>();
  const installProject = async (proj: PackProject): Promise<void> => {
    const name = projectName(proj);
    if (!mutate) {
      const repaired = repairRegisteredProjectLinks(proj, packDir, ws, claimedState, pack.name);
      if (repaired) progress.info(`restored ${repaired} relative pack link(s) in ${name}`);
    }
    const resolution = resolutions.get(name);
    const registered = mutate
      ? registerProject(proj, packDir, ws, claimedState, pack.name, progress, resolution)
      : readRegisteredProject(proj, ws);
    writeInstalledBase(ws, pack.name, upstream, [proj]);
    synced.add(name);
    // Before fixture sync, so slots receive the scaffolded files.
    scaffoldProjectFiles(name, ws, progress);
    const repoPaths = await prepareSlotRepos(registered, pool, ws.reposDir, progress, {
      mutate,
      adoptedRepo: selection.adopted.get(name),
      reference: selection.reference,
      concurrency,
      stdio: childStdio(progress),
    });
    const activeSlots = selection.slotSizing.get(name)?.activeSlots ?? registered.slots;
    const noSetup = Boolean(options.noSetup);
    const context = { ws, state: claimedState, poolPath, pool, progress, activeSlots, noSetup };
    for (let n = 1; n <= registered.slots; n++)
      installSlot(context, registered, n, repoPaths[n - 1], mutate);
  };
  for (const proj of selected.projects) {
    try {
      await installProject(proj);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // failures[] feeds a one-line-per-project CLI summary — keep it scannable;
      // the full (possibly multi-line) error goes to progress.info below.
      failures.push(`${projectName(proj)}: ${detail.split('\n')[0]}`);
      progress.info(
        `project ${projectName(proj)} failed — continuing with remaining projects: ${detail}`,
      );
    }
  }

  const complete = finishPack(pack, packDir, ws, progress, {
    mutate,
    noSetup: Boolean(options.noSetup),
    subset: selected.projects.length !== pack.projects.length,
    failures: failures.length,
  });

  const entry = nextOrigin(
    state.packs[pack.name],
    staged,
    !mutate || claimedState.packs[pack.name].projects.every((name) => synced.has(name)),
    options.autoCheckUpdates,
  );
  recordInstall(selection, entry, ws, claimedState, {
    source: staged.source,
    // Leave the content hash empty on a partial install so the next add is a full
    // repair (re-runs preflight for the failed slots) instead of a verify-only
    // no-op. A clean install stamps the real hash so re-runs stay verify-only.
    hash: complete || !mutate ? hash : '',
  });
  return {
    pack: selected,
    action,
    slots: selection.slots,
    failures,
    deferredSetup: Boolean(options.noSetup),
  };
}
