import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import {
  isValidSkillsOverridePath,
  normalizeSkillsSourceOverrideInput,
  type RunSkillsSourceOverride,
  type SkillsSourceOverride,
  type SkillsSourceOverrideProvenance,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import type { SlotVars } from '../core/config.js';
import { execFileArgv, isLocal } from '../core/exec.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { registerHostOperations, withHostOperation } from '../observability/performance.js';
import { farmslotRoot } from '../projects/repo-root.js';

export { normalizeSkillsSourceOverrideInput, toPortableSkillsSourceOverride };

const resolveOperation = 'skillsSourceOverride.resolve';
const verifyOperation = 'skillsSourceOverride.verify';
registerHostOperations([resolveOperation, verifyOperation]);

const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;
const GIT_TIMEOUT_MS = 30_000;
const HARDENED_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const;
const MAX_TREE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TREE_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_TREE_FILES = 10_000;
const SKILLS_BOUNDARY_MARKERS = [
  'skills',
  'templates',
  'plugins',
  '.claude-plugin',
  'SKILL.md',
] as const;

export interface ResolveSkillsSourceOverrideOptions {
  /** Base node-wide Skills repo used when resolving `ref`-only overrides without mutating it. */
  baseSkillsDir?: string;
  /** Directory under which immutable ref snapshots are materialized (defaults to `.farm-cache`). */
  cacheRoot?: string;
  /** Optional approved canonical parent directories for path-mode overrides. */
  allowedRoots?: readonly string[];
}

class GitCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitCommandError';
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string }> {
  const result = await execFileArgv(['git', ...HARDENED_GIT_ARGS, '-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new GitCommandError(
      `git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      result.exitCode,
      result.stderr,
    );
  }
  return { stdout: result.stdout };
}

async function runGitRaw(args: readonly string[]): Promise<{ stdout: string }> {
  const result = await execFileArgv(['git', ...HARDENED_GIT_ARGS, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new GitCommandError(
      `git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      result.exitCode,
      result.stderr,
    );
  }
  return { stdout: result.stdout };
}

function isProvenCorruptRepoRevParseError(error: unknown): boolean {
  if (!(error instanceof GitCommandError)) return false;
  return /not a git repository|ambiguous argument 'HEAD'|unknown revision|bad default revision|invalid object name/i.test(
    error.stderr,
  );
}

function configuredAllowedRoots(explicit?: readonly string[]): string[] {
  const raw =
    explicit ??
    (process.env.FARMSLOT_SKILLS_OVERRIDE_ROOTS
      ? process.env.FARMSLOT_SKILLS_OVERRIDE_ROOTS.split(path.delimiter).filter(Boolean)
      : []);
  return raw.map((entry) => entry.trim()).filter(Boolean);
}

async function assertWithinAllowedRoots(
  canonicalPath: string,
  label: string,
  allowedRoots?: readonly string[],
): Promise<void> {
  const roots = configuredAllowedRoots(allowedRoots);
  if (roots.length === 0) return;
  const canonicalRoots: string[] = [];
  for (const root of roots) {
    if (!isValidSkillsOverridePath(root)) {
      throw new Error(`Invalid configured Skills override root "${root}".`);
    }
    try {
      canonicalRoots.push(await realpath(root));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  const matched = canonicalRoots.some(
    (root) => canonicalPath === root || canonicalPath.startsWith(`${root}${path.sep}`),
  );
  if (!matched) {
    throw new Error(
      `${label} (${canonicalPath}) is outside the approved Skills override root(s).`,
    );
  }
}

async function canonicalDirectory(
  rawPath: string,
  label: string,
  options?: { allowedRoots?: readonly string[]; checkAllowedRoots?: boolean },
): Promise<string> {
  if (!isValidSkillsOverridePath(rawPath)) {
    throw new Error(
      `Invalid ${label} "${rawPath}": must be a safe absolute local directory path without traversal, forbidden system roots, or shell metacharacters.`,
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
  if (options?.checkAllowedRoots) {
    await assertWithinAllowedRoots(resolved, label, options.allowedRoots);
  }
  return resolved;
}

async function assertGitCheckoutRoot(dir: string, label: string): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(dir, ['rev-parse', '--show-toplevel']));
  } catch (error) {
    throw new Error(`${label} is not a valid git checkout: ${dir}.`, { cause: error });
  }
  const topLevel = stdout.trim();
  if (!topLevel) {
    throw new Error(`${label} is not a valid git worktree: ${dir}.`);
  }
  const canonicalTopLevel = await realpath(topLevel);
  if (canonicalTopLevel !== dir) {
    throw new Error(
      `${label} (${dir}) must be a git checkout or worktree root (ancestor repository is ${canonicalTopLevel}), not a subdirectory.`,
    );
  }
}

async function assertSkillsSourceBoundary(dir: string, label: string): Promise<void> {
  for (const marker of SKILLS_BOUNDARY_MARKERS) {
    try {
      await lstat(path.join(dir, marker));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  throw new Error(
    `${label} (${dir}) does not expose a recognized Skills source boundary (expected one of: ${SKILLS_BOUNDARY_MARKERS.join(', ')}).`,
  );
}

async function readHeadAndTree(
  dir: string,
  label: string,
): Promise<{ resolvedSha: string; treeSha: string }> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(dir, ['rev-parse', 'HEAD', 'HEAD^{tree}']));
  } catch (error) {
    throw new Error(`Failed to resolve HEAD commit in ${label} (${dir}).`, { cause: error });
  }
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const [resolvedSha, treeSha] = lines;
  if (!resolvedSha || !HEX_SHA1_RE.test(resolvedSha) || !treeSha || !HEX_SHA1_RE.test(treeSha)) {
    throw new Error(`${label} returned an invalid HEAD or tree SHA: "${stdout.trim()}".`);
  }
  return { resolvedSha, treeSha };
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

function isWithinRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * Hash the complete consumed filesystem tree beneath `canonicalPath` (excluding only top-level
 * `.git`), covering tracked, untracked, and `.gitignore`-ignored files as well as every symlink
 * (clean or dirty). Escaping/broken/directory symlinks, nested `.git` directories, and special
 * files are refused fail-closed.
 */
async function computeCheckoutDigest(input: {
  canonicalPath: string;
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
}): Promise<{ dirty: boolean; digest: string }> {
  const hash = createHash('sha256');
  hash.update(
    [
      'skills-override-v3',
      `sha:${input.resolvedSha}`,
      `tree:${input.treeSha}`,
      `dirty:${input.dirty ? 'true' : 'false'}`,
      '',
    ].join('\n'),
    'utf8',
  );

  let totalBytes = 0;
  let totalFiles = 0;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const names = (await readdir(dir)).sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      if (name === '.git') {
        if (relPrefix === '') continue;
        throw new Error(
          `Skills override contains a nested git repository at "${relPrefix}/${name}"; refusing fail-closed.`,
        );
      }
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const fullPath = path.join(dir, name);
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        const linkTarget = await readlink(fullPath);
        let resolvedTarget: string;
        try {
          resolvedTarget = await realpath(fullPath);
        } catch (error) {
          throw new Error(
            `Skills override contains an unresolvable symlink "${relPath}" -> "${linkTarget}"; refusing fail-closed.`,
            { cause: error },
          );
        }
        if (!isWithinRoot(input.canonicalPath, resolvedTarget)) {
          throw new Error(
            `Skills override symlink "${relPath}" escapes the checkout root (${resolvedTarget}); refusing fail-closed.`,
          );
        }
        const targetStat = await stat(resolvedTarget);
        if (!targetStat.isFile()) {
          throw new Error(
            `Skills override symlink "${relPath}" does not point to a regular file; refusing fail-closed.`,
          );
        }
        totalFiles += 1;
        if (totalFiles > MAX_TREE_FILES) {
          throw new Error(
            `Skills override exceeds the ${MAX_TREE_FILES} file digest limit.`,
          );
        }
        if (targetStat.size > MAX_TREE_FILE_BYTES) {
          throw new Error(
            `Skills override file "${relPath}" exceeds the ${MAX_TREE_FILE_BYTES} byte digest limit.`,
          );
        }
        totalBytes += targetStat.size;
        if (totalBytes > MAX_TREE_TOTAL_BYTES) {
          throw new Error(
            `Skills override content exceeds the ${MAX_TREE_TOTAL_BYTES} byte digest limit.`,
          );
        }
        const content = await readFile(resolvedTarget);
        hash.update(`symlink:${relPath}:${linkTarget}:${content.length}\n`, 'utf8');
        hash.update(content);
        hash.update('\n', 'utf8');
        continue;
      }

      if (info.isDirectory()) {
        hash.update(`dir:${relPath}\n`, 'utf8');
        await walk(fullPath, relPath);
        continue;
      }

      if (info.isFile()) {
        const resolvedFile = await realpath(fullPath);
        if (!isWithinRoot(input.canonicalPath, resolvedFile)) {
          throw new Error(
            `Skills override file "${relPath}" resolves outside the checkout root (${resolvedFile}); refusing fail-closed.`,
          );
        }
        totalFiles += 1;
        if (totalFiles > MAX_TREE_FILES) {
          throw new Error(
            `Skills override exceeds the ${MAX_TREE_FILES} file digest limit.`,
          );
        }
        if (info.size > MAX_TREE_FILE_BYTES) {
          throw new Error(
            `Skills override file "${relPath}" exceeds the ${MAX_TREE_FILE_BYTES} byte digest limit.`,
          );
        }
        totalBytes += info.size;
        if (totalBytes > MAX_TREE_TOTAL_BYTES) {
          throw new Error(
            `Skills override content exceeds the ${MAX_TREE_TOTAL_BYTES} byte digest limit.`,
          );
        }
        const content = await readFile(fullPath);
        hash.update(
          `file:${relPath}:${(info.mode & 0o777).toString(8)}:${content.length}\n`,
          'utf8',
        );
        hash.update(content);
        hash.update('\n', 'utf8');
        continue;
      }

      throw new Error(
        `Skills override contains unsupported file type at "${relPath}"; refusing fail-closed.`,
      );
    }
  };

  await walk(input.canonicalPath, '');
  return { dirty: input.dirty, digest: hash.digest('hex') };
}

type SnapshotCacheState = 'valid' | 'missing' | 'stale';

async function inspectSnapshotCache(
  snapshotDir: string,
  expectedSha: string,
): Promise<SnapshotCacheState> {
  let info;
  try {
    info = await lstat(snapshotDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new Error(
      `Failed to inspect Skills snapshot cache "${snapshotDir}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  if (!info.isDirectory()) return 'stale';

  const canonicalSnapshot = await realpath(snapshotDir);
  let revOut: string;
  try {
    ({ stdout: revOut } = await runGit(canonicalSnapshot, ['rev-parse', '--show-toplevel', 'HEAD']));
  } catch (error) {
    if (isProvenCorruptRepoRevParseError(error)) {
      return 'stale';
    }
    throw new Error(
      `Failed to inspect Skills snapshot cache "${canonicalSnapshot}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  const [topLevel, head] = revOut
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (!topLevel || !head || head !== expectedSha) return 'stale';
  const canonicalTopLevel = await realpath(topLevel);
  if (canonicalTopLevel !== canonicalSnapshot) return 'stale';

  // Any nonzero exit from `git status` is an inspection error — never classify it as stale.
  let statusOut: string;
  try {
    ({ stdout: statusOut } = await runGit(canonicalSnapshot, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]));
  } catch (error) {
    throw new Error(
      `Failed to inspect Skills snapshot cache status "${canonicalSnapshot}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  return statusOut.length === 0 ? 'valid' : 'stale';
}

async function materializeReadOnlyRefSnapshot(
  baseSkillsDir: string,
  resolvedSha: string,
  cacheRoot: string,
): Promise<string> {
  const snapshotsRoot = path.join(cacheRoot, 'skills-overrides');
  await mkdir(snapshotsRoot, { recursive: true });
  const snapshotDir = path.join(snapshotsRoot, resolvedSha);
  const initialState = await inspectSnapshotCache(snapshotDir, resolvedSha);
  if (initialState === 'valid') {
    return canonicalDirectory(snapshotDir, 'skills snapshot');
  }
  if (initialState === 'stale') {
    throw new Error(
      `Skills snapshot cache entry "${snapshotDir}" is stale, dirty, or does not match commit ${resolvedSha}; remove the corrupted cache directory and retry.`,
    );
  }

  const stagingDir = path.join(snapshotsRoot, `.tmp-${resolvedSha}-${randomUUID()}`);
  try {
    // Local clone + detached checkout creates an independent read-only snapshot at resolvedSha
    // without touching a single file, ref, or worktree entry inside baseSkillsDir.
    await runGitRaw(['clone', '--quiet', '--no-checkout', baseSkillsDir, stagingDir]);
    await runGit(stagingDir, ['checkout', '--quiet', '--detach', resolvedSha]);
    const { resolvedSha: actualSha } = await readHeadAndTree(stagingDir, 'skills snapshot');
    if (actualSha !== resolvedSha) {
      throw new Error(
        `Skills snapshot checked out ${actualSha} instead of expected ${resolvedSha}.`,
      );
    }
    try {
      await rename(stagingDir, snapshotDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EACCES') {
        const racedState = await inspectSnapshotCache(snapshotDir, resolvedSha);
        if (racedState === 'valid') {
          await rm(stagingDir, { recursive: true, force: true });
          return canonicalDirectory(snapshotDir, 'skills snapshot');
        }
        if (racedState === 'stale') {
          throw new Error(
            `Skills snapshot cache entry "${snapshotDir}" is stale, dirty, or does not match commit ${resolvedSha}; remove the corrupted cache directory and retry.`,
            { cause: error },
          );
        }
      }
      throw error;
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
  return withHostOperation(resolveOperation, () => resolveSkillsSourceOverrideInner(input, options));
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
    const canonicalPath = await canonicalDirectory(normalized.path, 'skillsSourceOverride.path', {
      allowedRoots: options.allowedRoots,
      checkAllowedRoots: true,
    });
    await assertGitCheckoutRoot(canonicalPath, 'skillsSourceOverride.path');
    await assertSkillsSourceBoundary(canonicalPath, 'skillsSourceOverride.path');
    const { resolvedSha, treeSha } = await readHeadAndTree(
      canonicalPath,
      'skillsSourceOverride.path',
    );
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
    const porcelainZ = (
      await runGit(canonicalPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    ).stdout;
    const dirty = porcelainZ.length > 0;
    const { digest } = await computeCheckoutDigest({
      canonicalPath,
      resolvedSha,
      treeSha,
      dirty,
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
  await assertGitCheckoutRoot(canonicalBase, 'METAMASK_SKILLS_DIR');
  const resolvedSha = await resolveCommitRef(canonicalBase, normalized.ref!, 'METAMASK_SKILLS_DIR');
  const treeSha = (
    await runGit(canonicalBase, ['rev-parse', `${resolvedSha}^{tree}`])
  ).stdout.trim();
  const cacheRoot = options.cacheRoot ?? path.join(farmslotRoot(), '.farm-cache');
  const snapshotPath = await materializeReadOnlyRefSnapshot(canonicalBase, resolvedSha, cacheRoot);
  await assertSkillsSourceBoundary(snapshotPath, 'skills snapshot');
  const { digest } = await computeCheckoutDigest({
    canonicalPath: snapshotPath,
    resolvedSha,
    treeSha,
    dirty: false,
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

/**
 * Re-verify a previously resolved `RunSkillsSourceOverride` binding fail-closed before consuming
 * it in slot claim, replan, write-task, hosted task init, or prepare. Never re-resolves symbolic
 * branch refs against a detached snapshot; verifies exact HEAD SHA, dirty state, and full-tree
 * byte digest.
 */
export function verifyResolvedSkillsSourceOverride(
  expected: RunSkillsSourceOverride,
  options: Pick<ResolveSkillsSourceOverrideOptions, 'allowedRoots'> = {},
): Promise<RunSkillsSourceOverride> {
  return withHostOperation(verifyOperation, async () => {
    const label = expected.mode === 'ref' ? 'skills snapshot' : 'skillsSourceOverride.path';
    const canonicalPath = await canonicalDirectory(expected.resolvedPath, label, {
      allowedRoots: options.allowedRoots,
      checkAllowedRoots: expected.mode === 'path',
    });
    await assertGitCheckoutRoot(canonicalPath, label);
    await assertSkillsSourceBoundary(canonicalPath, label);
    const { resolvedSha, treeSha } = await readHeadAndTree(canonicalPath, label);
    const porcelainZ = (
      await runGit(canonicalPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    ).stdout;
    const dirty = porcelainZ.length > 0;
    const { digest } = await computeCheckoutDigest({
      canonicalPath,
      resolvedSha,
      treeSha,
      dirty,
    });
    if (
      resolvedSha !== expected.resolvedSha ||
      dirty !== expected.dirty ||
      digest !== expected.digest
    ) {
      throw new Error(
        `Skills source override drifted from its recorded binding (${canonicalPath}): expected sha=${expected.resolvedSha} dirty=${expected.dirty} digest=${expected.digest}, found sha=${resolvedSha} dirty=${dirty} digest=${digest}. Create a new run to consume updated Skills bytes.`,
      );
    }
    return {
      ...expected,
      resolvedPath: canonicalPath,
    };
  });
}

/**
 * Local Skills overrides resolve to a gateway-host path and cannot be applied on a remote node
 * without host-side materialization. Refuse remote placements fail-closed.
 */
export function assertSkillsOverrideSlotHostCompatible(
  slot: Pick<SlotVars, 'slotId' | 'host' | 'machine'>,
  override: Pick<RunSkillsSourceOverride, 'resolvedPath'>,
): void {
  if (!isLocal(slot.host, slot.machine)) {
    throw new Error(
      `Local skillsSourceOverride (${override.resolvedPath}) cannot be applied to remote slot "${slot.slotId}" on host "${slot.host || slot.machine}": local Skills overrides require a slot on the gateway host.`,
    );
  }
}

/**
 * Prepare resets, switches branches, and cleans `slotRepo` before running fixtures and hooks.
 * Refuse any Skills override path that overlaps the slot checkout so prepare cannot mutate its
 * own Skills source mid-run.
 */
export async function assertSkillsOverrideDisjointFromSlotRepo(
  slotRepo: string,
  override: Pick<RunSkillsSourceOverride, 'resolvedPath'>,
): Promise<void> {
  let canonicalOverride: string;
  try {
    canonicalOverride = await realpath(override.resolvedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      canonicalOverride = path.resolve(override.resolvedPath);
    } else {
      throw error;
    }
  }
  let canonicalSlotRepo: string;
  try {
    canonicalSlotRepo = await realpath(slotRepo);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      canonicalSlotRepo = path.resolve(slotRepo);
    } else {
      throw error;
    }
  }
  if (
    isWithinRoot(canonicalSlotRepo, canonicalOverride) ||
    isWithinRoot(canonicalOverride, canonicalSlotRepo)
  ) {
    throw new Error(
      `skillsSourceOverride (${canonicalOverride}) overlaps slot checkout (${canonicalSlotRepo}); use a Skills checkout outside the slot repository so prepare cannot mutate its own Skills source.`,
    );
  }
}

/** Return project slots that reside on the local gateway host (eligible for local Skills overrides). */
export async function localSkillsOverrideAllowedSlots(
  project: string,
  allowedSlots?: readonly string[],
): Promise<{ hasProjectSlots: boolean; localSlotIds: string[] }> {
  const allowed = allowedSlots && allowedSlots.length > 0 ? new Set(allowedSlots) : null;
  const pools = await loadPoolConfigs(currentFarmPaths('gateway').pool);
  let hasProjectSlots = false;
  const localSlotIds: string[] = [];
  for (const pool of pools) {
    const poolIsLocal = isLocal(pool.host, pool.machine);
    for (const slot of pool.slots ?? []) {
      const slotProject = slot.project ?? pool.project;
      if (slotProject !== project) continue;
      if (allowed && !allowed.has(slot.id)) continue;
      hasProjectSlots = true;
      if (poolIsLocal) localSlotIds.push(slot.id);
    }
  }
  return { hasProjectSlots, localSlotIds };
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
