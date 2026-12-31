// onboarding/project-recovery.ts: what protects operator files while a pack sync replaces a project.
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
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

import type { AddProgress } from './add.js';
import { AddError } from './pack-error.js';
import { FARM_DIRS } from './pack-files.js';
import type { Workspace } from './workspace.js';

/** Where a pack sync copies the files it replaced or removed, under the farmslot clone. */
export const PACK_SYNC_BACKUPS = '.pack-sync-backups';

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

const PRESERVED_STAGE = '-preserved';

/**
 * Write `content` to a private sibling temp file, apply `mode`, then atomically rename over
 * `target` so restored files never appear with umask-default permissions or truncated bytes.
 */
export function writeFileAtomic(target: string, content: Buffer, mode: number): void {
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
export function retirePreservedStage(stage: string): void {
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
function pathCollision(root: string, rel: string, directory = false): string | undefined {
  if (rel === '.') return undefined;
  const parts = rel.split(sep);
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join(sep);
    const stat = lstatIfPresent(join(root, sub));
    if (!stat) return undefined;
    if (stat.isSymbolicLink()) return `a link at ${sub}`;
    if ((i < parts.length || directory) && !stat.isDirectory()) return `a file at ${sub}`;
    if (i === parts.length && !stat.isFile() && !directory) return `a directory at ${sub}`;
  }
  return undefined;
}

/** Copy every file of each `*-preserved` stage into `dest`, oldest first; returns the stages. */
export function replayInterruptedStages(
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
      const link = lstatSync(join(stage, rel)).isSymbolicLink();
      const collision = link ? pathCollision(dest, dirname(rel), true) : pathCollision(dest, rel);
      if (collision) {
        throw new AddError(
          `an interrupted sync left operator files of projects/${name} in ${stage}, but projects/${name} now has ${collision}; copy them back by hand, remove ${stage}, then re-add`,
        );
      }
    }
    for (const rel of files) {
      const stagedFile = join(stage, rel);
      const target = join(dest, rel);
      if (lstatSync(stagedFile).isSymbolicLink()) {
        replaceWithLink(target, readlinkSync(stagedFile));
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomic(target, readFileSync(stagedFile), statSync(stagedFile).mode);
    }
    progress.info(
      `restored ${files.length} operator file(s) in projects/${name} from an interrupted sync (${stage})`,
    );
  }
  return stages;
}

export interface PreservedFiles {
  files: Array<{ rel: string; content: Buffer; mode: number }>;
  links: Array<{ rel: string; target: string }>;
}

/** Operator files to put back after the replace: content and mode, since secrets are 0600. */
export function readPreserved(dest: string, rels: readonly string[]): PreservedFiles {
  const files: PreservedFiles['files'] = [];
  const links: PreservedFiles['links'] = [];
  for (const rel of rels) {
    const file = join(dest, rel);
    if (lstatSync(file).isSymbolicLink()) links.push({ rel, target: readlinkSync(file) });
    else files.push({ rel, content: readFileSync(file), mode: statSync(file).mode });
  }
  return { files, links };
}

export function replaceWithLink(file: string, target: string): void {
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
export function assertNoCollisions(
  { files, links }: PreservedFiles,
  src: string,
  name: string,
  packName: string,
): void {
  // A link replaces whatever the pack ships at its own path, so only its parents matter.
  const targets = [
    ...files.map(({ rel }) => ({ rel, collision: pathCollision(src, rel) })),
    ...links.map(({ rel }) => ({ rel, collision: pathCollision(src, dirname(rel), true) })),
  ];
  for (const { rel, collision } of targets) {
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
export function stageBeforeReplace(
  { name, src, dest }: { name: string; src: string; dest: string },
  backups: string,
  preserved: PreservedFiles,
  projectJson: { content: Buffer; mode: number; customized: boolean },
  progress: AddProgress,
): string | undefined {
  // A customized project.json joins the stage, so an interrupted sync still keeps it. It is a merge,
  // so the original it replaces is backed up below all the same.
  const { customized, ...merged } = projectJson;
  const staged: PreservedFiles = {
    files: [...preserved.files, ...(customized ? [{ rel: 'project.json', ...merged }] : [])],
    links: preserved.links,
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let stagingTmp: string | undefined;
  if (staged.files.length > 0 || staged.links.length > 0) {
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    stagingTmp = join(backups, `.${stamp}-${randomUUID()}-staging`);
    mkdirSync(stagingTmp, { mode: 0o700 });
  }
  try {
    if (stagingTmp) {
      for (const file of staged.files) {
        const to = join(stagingTmp, file.rel);
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        writeFileAtomic(to, file.content, file.mode);
      }
      for (const { rel, target } of staged.links) replaceWithLink(join(stagingTmp, rel), target);
    }
    // Anything else the replace would overwrite or delete (a local edit, or a file the pack does
    // not ship) is copied aside first, so a pack sync never loses it outright.
    const lost = filesPackReplaces(
      dest,
      src,
      (rel) => (rel === 'project.json' ? projectJson.content : readFileSync(join(src, rel))),
      new Set([...preserved.files, ...preserved.links].map(({ rel }) => rel)),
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
