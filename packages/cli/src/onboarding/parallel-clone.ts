// onboarding/parallel-clone.ts — resolve a project's slot repos and clone the missing ones a few
// at a time.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { defaultBranchProbeCommand, readDefaultBranchProbe } from '@farmslot/protocol';
import { isGitPackSource } from '@farmslot/protocol/node/farmslot-home';

import {
  buildGitClonePlan,
  type CloneStdio,
  type GitCloneTarget,
  slotCloneTarget,
} from './clone-progress.js';
import { gitOriginUrl, isShallowRepo } from './git-probe.js';
import { withoutUrlCredentials } from './pack-source.js';
import type { PoolConfig } from './pool-config.js';

/** Default clones in flight: blobless clones of a large repo are network- and CPU-bound. */
export const MAX_PARALLEL_SLOT_CLONES = 3;

export class SlotCloneError extends Error {}

export interface SlotClone {
  slotId: string;
  repoPath: string;
  target: GitCloneTarget;
  /** Step label reported once the clone is verified, e.g. `repo cloned (blobless)`. */
  label: string;
}

export interface SlotCloneRun {
  stdio: CloneStdio;
  /** Clones in flight at once (default {@link MAX_PARALLEL_SLOT_CLONES}). */
  concurrency?: number;
  info: (msg: string) => void;
  /** Throws when a finished clone cannot serve its slot; the clone is kept for the re-run to check. */
  verify: (repoPath: string) => void;
  /** Reports a verified clone, in completion order. */
  cloned: (clone: SlotClone) => void;
}

/** The registered project fields slot repos are resolved from. */
export interface SlotRepoProject {
  name: string;
  short: string;
  slots: number;
  repoUrl: string;
  defaultBranch: string;
}

export interface SlotRepoProgress {
  step: (s: { label: string; detail?: string }) => void;
  info: (msg: string) => void;
}

export interface SlotRepoOptions {
  /** False for an unchanged pack: existing repos are only verified. */
  mutate: boolean;
  /** Checkout registered as slot 1; later slots borrow its objects when no reference is given. */
  adoptedRepo?: string;
  reference?: string;
  concurrency: number;
  stdio: CloneStdio;
}

/** `cloneConcurrency` as given, or the default; anything but an integer `>= 1` refuses. */
export function resolveCloneConcurrency(
  value: number | undefined,
  fail: (message: string) => Error,
): number {
  if (value === undefined) return MAX_PARALLEL_SLOT_CLONES;
  if (!Number.isInteger(value) || value < 1) {
    throw fail(`cloneConcurrency must be an integer >= 1, got ${value}`);
  }
  return value;
}

/** Equivalent-URL compare: .git suffix and trailing slashes don't make a different repo. */
export function sameRepoUrl(a: string, b: string): boolean {
  const normalize = (u: string): string => u.replace(/\/+$/, '').replace(/\.git$/, '');
  return normalize(a) === normalize(b);
}

export function sameRepo(origin: string, repoUrl: string): boolean {
  const url = isAbsolute(repoUrl) ? `file://${repoUrl}` : repoUrl;
  return sameRepoUrl(origin, repoUrl) || sameRepoUrl(origin, url);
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
  if (!probe.readable)
    throw new SlotCloneError(`cannot read slot repo ${repoPath}: ${probe.error}`);
  if (probe.blocker) throw new SlotCloneError(`slot repo ${repoPath}: ${probe.blocker}`);
}

/** The clone a new slot repo needs, or null once an existing clone is proven to serve the slot. */
function planSlotClone(
  project: SlotRepoProject,
  slotId: string,
  repoPath: string,
  progress: SlotRepoProgress,
  reference?: string,
): SlotClone | null {
  const { repoUrl } = project;
  if (!isAbsolute(repoUrl) && !isGitPackSource(repoUrl) && !repoUrl.startsWith('file://')) {
    throw new SlotCloneError(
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
      throw new SlotCloneError(
        `slot repo ${repoPath} tracks ${withoutUrlCredentials(origin) || '(no origin remote)'}, but the pack declares ${repoUrl} — move or remove the old clone, then re-run project add`,
      );
    }
    assertDefaultBranchCheckable(repoPath, project.defaultBranch);
    progress.info(`repo exists: ${repoPath}`);
    return null;
  }
  if (reference && isShallowRepo(reference)) {
    // Git cannot borrow objects from a shallow checkout: --reference-if-able skips it and the
    // clone silently becomes a full, non-blobless clone. A blobless clone is faster and smaller.
    progress.info(`reference ${reference} is a shallow clone; cloning blobless instead`);
  } else if (reference) {
    // Borrow objects from the local checkout, then copy them in: a full, independent clone
    // without network cost and without sharing that checkout's worktree branch locks.
    const target = slotCloneTarget(url, repoPath, reference);
    return { slotId, repoPath, target, label: `repo cloned (reference ${reference})` };
  }
  const target = slotCloneTarget(url, repoPath);
  return { slotId, repoPath, target, label: 'repo cloned (blobless)' };
}

/**
 * Resolve every slot's repo in slot order — the adopted checkout is validated as slot 1 and
 * existing clones are verified — then clone the missing ones concurrently. Returns the repo
 * paths, slot 1 first.
 */
export async function prepareSlotRepos(
  project: SlotRepoProject,
  pool: Pick<PoolConfig, 'machine' | 'slots'>,
  reposDir: string,
  progress: SlotRepoProgress,
  opts: SlotRepoOptions,
): Promise<string[]> {
  const repoPaths: string[] = [];
  const clones: SlotClone[] = [];
  for (let n = 1; n <= project.slots; n++) {
    const slotId = `${pool.machine}-${project.short}-${n}`;
    // Slot-id conflicts were rejected before; `existing` is this project's own slot or absent.
    const existing = pool.slots.find((s) => s.id === slotId);
    const adopting = n === 1 ? opts.adoptedRepo : undefined;
    if (adopting && existing && existing.repo !== adopting) {
      throw new SlotCloneError(
        `slot ${slotId} already uses ${existing.repo} — remove that slot from the pool before adopting ${adopting}`,
      );
    }
    // Honor an operator-repointed slot repo; default for new slots.
    const repoPath = adopting ?? existing?.repo ?? join(reposDir, `${project.short}-${n}`);
    repoPaths.push(repoPath);
    if (!opts.mutate) {
      // An unchanged pack is verified too: a slot repo narrowed after it was added cannot prepare.
      assertDefaultBranchCheckable(repoPath, project.defaultBranch);
    } else if (adopting) {
      const origin = gitOriginUrl(adopting);
      if (!sameRepo(origin, project.repoUrl)) {
        throw new SlotCloneError(
          `--adopt ${adopting} tracks ${withoutUrlCredentials(origin) || '(no origin remote)'}, but ${project.name} declares ${project.repoUrl}`,
        );
      }
      assertDefaultBranchCheckable(adopting, project.defaultBranch);
      progress.step({
        label: `repo adopted (now owned by slot ${slotId}; keep personal work in another clone)`,
        detail: adopting,
      });
    } else {
      const reference = opts.reference ?? opts.adoptedRepo;
      const clone = planSlotClone(project, slotId, repoPath, progress, reference);
      if (clone) clones.push(clone);
    }
  }
  await cloneSlotRepos(clones, {
    stdio: opts.stdio,
    concurrency: opts.concurrency,
    info: progress.info,
    verify: (repoPath) => assertDefaultBranchCheckable(repoPath, project.defaultBranch),
    cloned: (clone) => progress.step({ label: clone.label, detail: clone.repoPath }),
  });
  return repoPaths;
}

function spawnGit(args: string[], stdio: CloneStdio): Promise<void> {
  return new Promise((resolveClone, rejectClone) => {
    const child = spawn('git', args, { cwd: '/', stdio });
    child.once('error', (error) =>
      rejectClone(new SlotCloneError(`git failed to start: ${error.message}`)),
    );
    child.once('close', (code, signal) => {
      if (code === 0) resolveClone();
      else rejectClone(new SlotCloneError(`git ${args.join(' ')} exited ${code ?? signal}`));
    });
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Clone `clones` with at most `concurrency` in flight. Concurrent clones run `--quiet` with one
 * status line each, since git's `\r` progress bars would interleave; a single clone keeps the
 * live progress of a terminal. After a failure no further clone starts, the ones in flight
 * settle, and every directory a failed clone created is removed (one that existed before is
 * left alone); then the failures are thrown together.
 */
export async function cloneSlotRepos(clones: SlotClone[], run: SlotCloneRun): Promise<void> {
  const concurrency = Math.min(run.concurrency ?? MAX_PARALLEL_SLOT_CLONES, clones.length);
  const isTty = concurrency > 1 ? false : Boolean(process.stderr.isTTY);
  const queue = [...clones];
  const failures: string[] = [];
  const worker = async (): Promise<void> => {
    for (let clone = queue.shift(); clone; clone = failures.length ? undefined : queue.shift()) {
      const preexisting = existsSync(clone.repoPath);
      const plan = buildGitClonePlan(run.stdio, clone.target, isTty);
      if (plan.statusLine) run.info(`slot ${clone.slotId}: ${plan.statusLine}`);
      try {
        await spawnGit(plan.args, run.stdio);
      } catch (error) {
        failures.push(`${clone.slotId}: ${messageOf(error)}`);
        // A clone cut short leaves a directory no re-run can use; never remove one it did not create.
        if (!preexisting) rmSync(clone.repoPath, { recursive: true, force: true });
        continue;
      }
      try {
        run.verify(clone.repoPath);
        run.cloned(clone);
      } catch (error) {
        failures.push(`${clone.slotId}: ${messageOf(error)}`);
      }
    }
  };
  await Promise.allSettled(Array.from({ length: concurrency }, worker));
  if (failures.length === 0) return;
  const skipped = queue.length ? `; not started: ${queue.map((c) => c.slotId).join(', ')}` : '';
  throw new SlotCloneError(`slot clone failed — ${failures.join('; ')}${skipped}`);
}
