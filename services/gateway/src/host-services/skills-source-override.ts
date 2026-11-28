import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  isValidSkillsOverridePath,
  normalizeSkillsSourceOverrideInput,
  type RunSkillsSourceOverride,
  type SkillsSourceOverride,
  type SkillsSourceOverrideProvenance,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';

import { execFileArgv } from '../core/exec.js';
import { registerHostOperations, withHostOperation } from '../observability/performance.js';
import { farmslotRoot } from '../projects/repo-root.js';

export { normalizeSkillsSourceOverrideInput, toPortableSkillsSourceOverride };

const operation = 'skillsSourceOverride.resolve';
registerHostOperations([operation]);

const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;
const GIT_TIMEOUT_MS = 30_000;

export interface ResolveSkillsSourceOverrideOptions {
  /** Base node-wide Skills repo used when resolving `ref`-only overrides without mutating it. */
  baseSkillsDir?: string;
  /** Directory under which immutable ref snapshots are materialized (defaults to `.farm-cache`). */
  cacheRoot?: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string }> {
  const result = await execFileArgv(['git', '-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return { stdout: result.stdout };
}

async function runGitRaw(args: readonly string[]): Promise<{ stdout: string }> {
  const result = await execFileArgv(['git', ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return { stdout: result.stdout };
}

async function canonicalDirectory(rawPath: string, label: string): Promise<string> {
  if (!isValidSkillsOverridePath(rawPath)) {
    throw new Error(
      `Invalid ${label} "${rawPath}": must be a safe absolute local directory path without traversal or shell metacharacters.`,
    );
  }
  let info;
  try {
    info = await stat(rawPath);
  } catch (error) {
    throw new Error(
      `${label} does not exist or is unreadable: ${rawPath} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`,
      { cause: error },
    );
  }
  if (!info.isDirectory()) {
    throw new Error(`${label} is not a directory: ${rawPath}.`);
  }
  const resolved = await realpath(rawPath);
  if (!isValidSkillsOverridePath(resolved)) {
    throw new Error(
      `${label} resolves to an unsafe local path "${resolved}"; refusing fail-closed.`,
    );
  }
  return resolved;
}

async function assertGitWorkTree(dir: string, label: string): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(dir, ['rev-parse', '--is-inside-work-tree']));
  } catch (error) {
    throw new Error(`${label} is not a valid git checkout: ${dir}.`, { cause: error });
  }
  if (stdout.trim() !== 'true') {
    throw new Error(`${label} is not a valid git worktree: ${dir}.`);
  }
}

async function readHeadSha(dir: string, label: string): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(dir, ['rev-parse', 'HEAD']));
  } catch (error) {
    throw new Error(`Failed to resolve HEAD commit in ${label} (${dir}).`, { cause: error });
  }
  const sha = stdout.trim();
  if (!HEX_SHA1_RE.test(sha)) {
    throw new Error(`${label} returned an invalid HEAD commit SHA: "${sha}".`);
  }
  return sha;
}

async function resolveCommitRef(dir: string, ref: string, label: string): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(dir, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]));
  } catch (error) {
    throw new Error(
      `Skills ref "${ref}" could not be resolved in ${label} (${dir}). Ensure the ref exists locally.`,
      { cause: error },
    );
  }
  const sha = stdout.trim();
  if (!HEX_SHA1_RE.test(sha)) {
    throw new Error(`Skills ref "${ref}" resolved to an invalid commit SHA: "${sha}".`);
  }
  return sha;
}

function computeOverrideDigest(input: {
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
  porcelain: string;
  diff: string;
}): string {
  return createHash('sha256')
    .update(
      [
        'skills-override-v1',
        `sha:${input.resolvedSha}`,
        `tree:${input.treeSha}`,
        `dirty:${input.dirty ? 'true' : 'false'}`,
        `porcelain:${input.porcelain}`,
        `diff:${input.diff}`,
      ].join('\n'),
      'utf8',
    )
    .digest('hex');
}

async function snapshotMatchesSha(snapshotDir: string, expectedSha: string): Promise<boolean> {
  try {
    const info = await stat(snapshotDir);
    if (!info.isDirectory()) return false;
    const head = (await runGit(snapshotDir, ['rev-parse', 'HEAD'])).stdout.trim();
    if (head !== expectedSha) return false;
    const status = (await runGit(snapshotDir, ['status', '--porcelain', '--', '.'])).stdout.trim();
    return status.length === 0;
  } catch {
    // Missing or incomplete snapshot directory — caller will materialize a fresh copy.
    return false;
  }
}

async function materializeReadOnlyRefSnapshot(
  baseSkillsDir: string,
  resolvedSha: string,
  cacheRoot: string,
): Promise<string> {
  const snapshotsRoot = path.join(cacheRoot, 'skills-overrides');
  await mkdir(snapshotsRoot, { recursive: true });
  const snapshotDir = path.join(snapshotsRoot, resolvedSha);
  if (await snapshotMatchesSha(snapshotDir, resolvedSha)) {
    return canonicalDirectory(snapshotDir, 'skills snapshot');
  }

  const stagingDir = path.join(snapshotsRoot, `.tmp-${resolvedSha}-${randomUUID()}`);
  try {
    // Local clone + detached checkout creates an independent read-only snapshot at resolvedSha
    // without touching a single file, ref, or worktree entry inside baseSkillsDir.
    await runGitRaw(['clone', '--quiet', '--no-checkout', baseSkillsDir, stagingDir]);
    await runGit(stagingDir, ['checkout', '--quiet', '--detach', resolvedSha]);
    const actualSha = await readHeadSha(stagingDir, 'skills snapshot');
    if (actualSha !== resolvedSha) {
      throw new Error(
        `Skills snapshot checked out ${actualSha} instead of expected ${resolvedSha}.`,
      );
    }
    try {
      await rename(stagingDir, snapshotDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EACCES') &&
        (await snapshotMatchesSha(snapshotDir, resolvedSha))
      ) {
        await rm(stagingDir, { recursive: true, force: true });
      } else {
        throw error;
      }
    }
    return canonicalDirectory(snapshotDir, 'skills snapshot');
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Resolve and fail-closed validate a per-run local Skills source override without
 * mutating the shared node-wide `METAMASK_SKILLS_DIR` checkout.
 */
export function resolveSkillsSourceOverride(
  input: SkillsSourceOverride,
  options: ResolveSkillsSourceOverrideOptions = {},
): Promise<RunSkillsSourceOverride> {
  return withHostOperation(operation, () => resolveSkillsSourceOverrideInner(input, options));
}

async function resolveSkillsSourceOverrideInner(
  input: SkillsSourceOverride,
  options: ResolveSkillsSourceOverrideOptions,
): Promise<RunSkillsSourceOverride> {
  const normalized = normalizeSkillsSourceOverrideInput({ skillsSourceOverride: input });
  if (!normalized) {
    throw new Error('skillsSourceOverride requires a local path, a local ref, or both.');
  }

  if (normalized.path) {
    const canonicalPath = await canonicalDirectory(normalized.path, 'skillsSourceOverride.path');
    await assertGitWorkTree(canonicalPath, 'skillsSourceOverride.path');
    const resolvedSha = await readHeadSha(canonicalPath, 'skillsSourceOverride.path');
    if (normalized.ref) {
      const refSha = await resolveCommitRef(
        canonicalPath,
        normalized.ref,
        'skillsSourceOverride.path',
      );
      if (refSha !== resolvedSha) {
        throw new Error(
          `skillsSourceOverride.path (${canonicalPath}) is at ${resolvedSha}, not requested ref "${normalized.ref}" (${refSha}); read-only path overrides are never checked out or mutated.`,
        );
      }
    }
    const treeSha = (await runGit(canonicalPath, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
    const porcelain = (await runGit(canonicalPath, ['status', '--porcelain', '--', '.'])).stdout;
    const dirty = porcelain.trim().length > 0;
    const diff = dirty ? (await runGit(canonicalPath, ['diff', 'HEAD', '--', '.'])).stdout : '';
    const digest = computeOverrideDigest({
      resolvedSha,
      treeSha,
      dirty,
      porcelain,
      diff,
    });
    return {
      mode: 'path',
      ...(normalized.ref ? { requestedRef: normalized.ref } : {}),
      resolvedPath: canonicalPath,
      resolvedSha,
      dirty,
      digest,
    };
  }

  // Ref-only mode: resolve against baseSkillsDir and materialize an isolated snapshot.
  const rawBase = options.baseSkillsDir?.trim() || process.env.METAMASK_SKILLS_DIR?.trim();
  if (!rawBase) {
    throw new Error(
      `skillsRef "${normalized.ref}" requires METAMASK_SKILLS_DIR to be configured on the host/slot or an explicit skillsSourceOverride.path.`,
    );
  }
  const canonicalBase = await canonicalDirectory(rawBase, 'METAMASK_SKILLS_DIR');
  await assertGitWorkTree(canonicalBase, 'METAMASK_SKILLS_DIR');
  const resolvedSha = await resolveCommitRef(canonicalBase, normalized.ref!, 'METAMASK_SKILLS_DIR');
  const treeSha = (
    await runGit(canonicalBase, ['rev-parse', `${resolvedSha}^{tree}`])
  ).stdout.trim();
  const cacheRoot = options.cacheRoot ?? path.join(farmslotRoot(), '.farm-cache');
  const snapshotPath = await materializeReadOnlyRefSnapshot(canonicalBase, resolvedSha, cacheRoot);
  const digest = computeOverrideDigest({
    resolvedSha,
    treeSha,
    dirty: false,
    porcelain: '',
    diff: '',
  });
  return {
    mode: 'ref',
    requestedRef: normalized.ref,
    resolvedPath: snapshotPath,
    resolvedSha,
    dirty: false,
    digest,
  };
}

/** Per-run environment bindings exported to write-task, hosted-task-init, fixtures, and prepare hooks. */
export function skillsOverrideEnv(
  override: Pick<RunSkillsSourceOverride, 'resolvedPath' | 'requestedRef'> | undefined,
): Record<string, string> {
  if (!override) return {};
  return {
    METAMASK_SKILLS_DIR: override.resolvedPath,
    FARMSLOT_SKILLS_SOURCE_OVERRIDE: override.resolvedPath,
    ...(override.requestedRef ? { FARMSLOT_SKILLS_REF: override.requestedRef } : {}),
  };
}

/** Exported type helper for callers building portable provenance objects. */
export type { RunSkillsSourceOverride, SkillsSourceOverride, SkillsSourceOverrideProvenance };
