import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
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

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { execFileArgv, isLocal } from '../core/exec.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { registerHostOperations, withHostOperation } from '../observability/performance.js';
import { farmslotRoot } from '../projects/repo-root.js';

export { normalizeSkillsSourceOverrideInput, toPortableSkillsSourceOverride };

const resolveOperation = 'skillsSourceOverride.resolve';
const verifyOperation = 'skillsSourceOverride.verify';
registerHostOperations([resolveOperation, verifyOperation]);

const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const GIT_TIMEOUT_MS = 30_000;
const HARDENED_GIT_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '--no-optional-locks',
] as const;
const MAX_TREE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TREE_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TREE_ENTRIES = 10_000;
const DEFAULT_TREE_WALK_TIMEOUT_MS = 10_000;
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
  /** Directory under which immutable snapshots are materialized (defaults to `.farm-cache`). */
  cacheRoot?: string;
  /** Optional approved canonical parent directories for path-mode overrides. */
  allowedRoots?: readonly string[];
  /** Upper bound on total filesystem entries (directories, files, symlinks) scanned per digest. */
  maxTreeEntries?: number;
  /** Wall-clock deadline in ms for tree traversal and hashing. */
  treeWalkTimeoutMs?: number;
}

interface SnapshotReceipt {
  schemaVersion: 1;
  mode: 'path' | 'ref';
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
  digest: string;
  materializedAt: string;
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

interface CapturedTreeEntry {
  kind: 'dir' | 'file' | 'symlink';
  relPath: string;
  mode?: number;
  content?: Buffer;
  linkTarget?: string;
}

interface TreeWalkBounds {
  maxTreeEntries?: number;
  treeWalkTimeoutMs?: number;
}

/**
 * Hash the complete consumed filesystem tree beneath `canonicalPath` (excluding only top-level
 * `.git`), covering tracked, untracked, and `.gitignore`-ignored files as well as every symlink
 * (clean or dirty). Counts ALL entries (directories, files, symlinks) against the entry cap and
 * enforces a wall-clock traversal deadline. Escaping/broken/directory symlinks, nested `.git`
 * directories, and special files are refused fail-closed.
 */
async function computeCheckoutDigest(input: {
  canonicalPath: string;
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
  captureEntries?: boolean;
  bounds?: TreeWalkBounds;
}): Promise<{ dirty: boolean; digest: string; captured?: CapturedTreeEntry[] }> {
  const maxEntries = input.bounds?.maxTreeEntries ?? DEFAULT_MAX_TREE_ENTRIES;
  const timeoutMs = input.bounds?.treeWalkTimeoutMs ?? DEFAULT_TREE_WALK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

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
  let totalEntries = 0;
  const captured: CapturedTreeEntry[] | undefined = input.captureEntries ? [] : undefined;

  const checkBudget = () => {
    if (Date.now() > deadline) {
      throw new Error(
        `Skills override tree inspection exceeded the ${timeoutMs}ms traversal deadline.`,
      );
    }
    if (totalEntries > maxEntries) {
      throw new Error(
        `Skills override exceeds the ${maxEntries} entry digest limit (counting directories, files, and symlinks).`,
      );
    }
  };

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    checkBudget();
    const names = (await readdir(dir)).sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      if (name === '.git') {
        if (relPrefix === '') continue;
        throw new Error(
          `Skills override contains a nested git repository at "${relPrefix}/${name}"; refusing fail-closed.`,
        );
      }
      totalEntries += 1;
      checkBudget();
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
        captured?.push({ kind: 'symlink', relPath, linkTarget });
        continue;
      }

      if (info.isDirectory()) {
        hash.update(`dir:${relPath}\n`, 'utf8');
        captured?.push({ kind: 'dir', relPath });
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
        const mode = info.mode & 0o777;
        const execFlag = info.mode & 0o111 ? 'x' : '-';
        hash.update(`file:${relPath}:${execFlag}:${content.length}\n`, 'utf8');
        hash.update(content);
        hash.update('\n', 'utf8');
        captured?.push({ kind: 'file', relPath, mode, content });
        continue;
      }

      throw new Error(
        `Skills override contains unsupported file type at "${relPath}"; refusing fail-closed.`,
      );
    }
  };

  await walk(input.canonicalPath, '');
  return { dirty: input.dirty, digest: hash.digest('hex'), ...(captured ? { captured } : {}) };
}

/** Recursively chmod a materialized snapshot read-only (bottom-up so parent dirs lose write last). */
async function protectTreeReadOnly(dir: string): Promise<void> {
  const names = await readdir(dir);
  for (const name of names) {
    const full = path.join(dir, name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await protectTreeReadOnly(full);
    } else if (info.isFile()) {
      const execBits = info.mode & 0o111;
      await chmod(full, execBits ? 0o555 : 0o444);
    }
  }
  await chmod(dir, 0o555);
}

/** Restore write bits bottom-down so a protected read-only snapshot directory can be deleted cleanly. */
async function unprotectTreeWritable(dir: string): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(dir, 0o700);
    const names = await readdir(dir);
    for (const name of names) {
      await unprotectTreeWritable(path.join(dir, name));
    }
  } else if (info.isFile()) {
    await chmod(dir, 0o600);
  }
}

/** Safely remove a read-only protected snapshot directory (and optional sibling receipt). */
export async function removeProtectedSkillsSnapshot(snapshotDir: string): Promise<void> {
  await unprotectTreeWritable(snapshotDir);
  await rm(snapshotDir, { recursive: true, force: true });
  const receiptPath = snapshotReceiptPath(snapshotDir);
  try {
    await chmod(receiptPath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await rm(receiptPath, { force: true });
}

function snapshotReceiptPath(snapshotDir: string): string {
  return `${snapshotDir}.receipt.json`;
}

function parseSnapshotReceipt(raw: string): SnapshotReceipt | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.schemaVersion !== 1 ||
      (parsed.mode !== 'path' && parsed.mode !== 'ref') ||
      typeof parsed.resolvedSha !== 'string' ||
      !HEX_SHA1_RE.test(parsed.resolvedSha) ||
      typeof parsed.treeSha !== 'string' ||
      !HEX_SHA1_RE.test(parsed.treeSha) ||
      typeof parsed.dirty !== 'boolean' ||
      typeof parsed.digest !== 'string' ||
      !HEX_SHA256_RE.test(parsed.digest) ||
      typeof parsed.materializedAt !== 'string'
    ) {
      return null;
    }
    return parsed as unknown as SnapshotReceipt;
  } catch {
    // Malformed receipt — caller treats cache entry as stale fail-closed.
    return null;
  }
}

async function readSnapshotReceipt(receiptPath: string): Promise<SnapshotReceipt | 'missing' | 'invalid'> {
  let raw: string;
  try {
    raw = await readFile(receiptPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new Error(
      `Failed to read Skills snapshot receipt "${receiptPath}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  return parseSnapshotReceipt(raw) ?? 'invalid';
}

async function writeSnapshotReceipt(receiptPath: string, receipt: SnapshotReceipt): Promise<void> {
  const tmpPath = `${receiptPath}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o444 });
    await rename(tmpPath, receiptPath);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

type SnapshotCacheInspection =
  | { state: 'missing' }
  | { state: 'stale'; reason: string }
  | { state: 'valid'; digest: string };

async function inspectSnapshotCache(
  snapshotDir: string,
  expected: {
    mode: 'path' | 'ref';
    resolvedSha: string;
    treeSha: string;
    dirty: boolean;
    digest?: string;
  },
  bounds?: TreeWalkBounds,
): Promise<SnapshotCacheInspection> {
  let info;
  try {
    info = await lstat(snapshotDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    throw new Error(
      `Failed to inspect Skills snapshot cache "${snapshotDir}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  if (!info.isDirectory()) return { state: 'stale', reason: 'not a directory' };

  const receipt = await readSnapshotReceipt(snapshotReceiptPath(snapshotDir));
  if (receipt === 'missing' || receipt === 'invalid') {
    return { state: 'stale', reason: `trusted snapshot receipt is ${receipt}` };
  }
  if (
    receipt.mode !== expected.mode ||
    receipt.resolvedSha !== expected.resolvedSha ||
    receipt.treeSha !== expected.treeSha ||
    receipt.dirty !== expected.dirty ||
    (expected.digest !== undefined && receipt.digest !== expected.digest)
  ) {
    return { state: 'stale', reason: 'snapshot receipt does not match expected identity' };
  }

  const canonicalSnapshot = await realpath(snapshotDir);
  let revOut: string;
  try {
    ({ stdout: revOut } = await runGit(canonicalSnapshot, ['rev-parse', '--show-toplevel', 'HEAD']));
  } catch (error) {
    if (isProvenCorruptRepoRevParseError(error)) {
      return { state: 'stale', reason: 'corrupt git metadata' };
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
  if (!topLevel || !head || head !== expected.resolvedSha) {
    return { state: 'stale', reason: 'HEAD mismatch' };
  }
  const canonicalTopLevel = await realpath(topLevel);
  if (canonicalTopLevel !== canonicalSnapshot) {
    return { state: 'stale', reason: 'git toplevel mismatch' };
  }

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
  const actualDirty = statusOut.length > 0;
  if (actualDirty !== expected.dirty) {
    return { state: 'stale', reason: `dirty state changed (${actualDirty})` };
  }

  // Verify the complete full-tree byte digest against the trusted receipt (catches ignored files).
  const { digest: actualDigest } = await computeCheckoutDigest({
    canonicalPath: canonicalSnapshot,
    resolvedSha: expected.resolvedSha,
    treeSha: expected.treeSha,
    dirty: actualDirty,
    bounds,
  });
  if (actualDigest !== receipt.digest) {
    return {
      state: 'stale',
      reason: `content digest mismatch (expected ${receipt.digest}, found ${actualDigest})`,
    };
  }
  return { state: 'valid', digest: receipt.digest };
}

async function materializeReadOnlyRefSnapshot(
  baseSkillsDir: string,
  resolvedSha: string,
  treeSha: string,
  cacheRoot: string,
  bounds?: TreeWalkBounds,
): Promise<{ snapshotPath: string; digest: string }> {
  const snapshotsRoot = path.join(cacheRoot, 'skills-overrides');
  await mkdir(snapshotsRoot, { recursive: true });
  const snapshotDir = path.join(snapshotsRoot, resolvedSha);
  const expected = { mode: 'ref' as const, resolvedSha, treeSha, dirty: false };
  const initial = await inspectSnapshotCache(snapshotDir, expected, bounds);
  if (initial.state === 'valid') {
    return {
      snapshotPath: await canonicalDirectory(snapshotDir, 'skills snapshot'),
      digest: initial.digest,
    };
  }
  if (initial.state === 'stale') {
    throw new Error(
      `Skills snapshot cache entry "${snapshotDir}" is stale or mutated (${initial.reason}); remove the corrupted cache directory and receipt, then retry.`,
    );
  }

  const stagingDir = path.join(snapshotsRoot, `.tmp-${resolvedSha}-${randomUUID()}`);
  try {
    // Local clone + detached checkout creates an independent snapshot at resolvedSha
    // without touching a single file, ref, or worktree entry inside baseSkillsDir.
    await runGitRaw(['clone', '--quiet', '--no-checkout', baseSkillsDir, stagingDir]);
    await runGit(stagingDir, ['checkout', '--quiet', '--detach', resolvedSha]);
    const { resolvedSha: actualSha } = await readHeadAndTree(stagingDir, 'skills snapshot');
    if (actualSha !== resolvedSha) {
      throw new Error(
        `Skills snapshot checked out ${actualSha} instead of expected ${resolvedSha}.`,
      );
    }
    const canonicalStaging = await canonicalDirectory(stagingDir, 'skills snapshot');
    await assertSkillsSourceBoundary(canonicalStaging, 'skills snapshot');
    const { digest } = await computeCheckoutDigest({
      canonicalPath: canonicalStaging,
      resolvedSha,
      treeSha,
      dirty: false,
      bounds,
    });
    await protectTreeReadOnly(stagingDir);
    const receipt: SnapshotReceipt = {
      schemaVersion: 1,
      mode: 'ref',
      resolvedSha,
      treeSha,
      dirty: false,
      digest,
      materializedAt: new Date().toISOString(),
    };
    try {
      await rename(stagingDir, snapshotDir);
      await writeSnapshotReceipt(snapshotReceiptPath(snapshotDir), receipt);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EACCES') {
        const raced = await inspectSnapshotCache(snapshotDir, expected, bounds);
        if (raced.state === 'valid') {
          await removeProtectedSkillsSnapshot(stagingDir);
          return {
            snapshotPath: await canonicalDirectory(snapshotDir, 'skills snapshot'),
            digest: raced.digest,
          };
        }
        if (raced.state === 'stale') {
          throw new Error(
            `Skills snapshot cache entry "${snapshotDir}" is stale or mutated (${raced.reason}); remove the corrupted cache directory and receipt, then retry.`,
            { cause: error },
          );
        }
      }
      throw error;
    }
    return {
      snapshotPath: await canonicalDirectory(snapshotDir, 'skills snapshot'),
      digest,
    };
  } catch (error) {
    await removeProtectedSkillsSnapshot(stagingDir);
    throw error;
  }
}

/**
 * Freeze a verified path-mode checkout into an immutable, read-only, digest-sealed snapshot
 * directory so concurrent or post-verification edits to the user's mutable checkout cannot
 * alter the bytes consumed by catalog selection, write-task, hosted task init, or prepare.
 */
async function materializeProtectedPathSnapshot(input: {
  sourcePath: string;
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
  digest: string;
  captured: readonly CapturedTreeEntry[];
  cacheRoot: string;
  bounds?: TreeWalkBounds;
}): Promise<string> {
  const snapshotsRoot = path.join(input.cacheRoot, 'skills-overrides');
  await mkdir(snapshotsRoot, { recursive: true });
  const snapshotDir = path.join(snapshotsRoot, `path-${input.digest}`);
  const expected = {
    mode: 'path' as const,
    resolvedSha: input.resolvedSha,
    treeSha: input.treeSha,
    dirty: input.dirty,
    digest: input.digest,
  };
  const initial = await inspectSnapshotCache(snapshotDir, expected, input.bounds);
  if (initial.state === 'valid') {
    return canonicalDirectory(snapshotDir, 'skills snapshot');
  }
  if (initial.state === 'stale') {
    throw new Error(
      `Skills snapshot cache entry "${snapshotDir}" is stale or mutated (${initial.reason}); remove the corrupted cache directory and receipt, then retry.`,
    );
  }

  const stagingDir = path.join(snapshotsRoot, `.tmp-path-${input.digest}-${randomUUID()}`);
  try {
    await runGitRaw(['clone', '--quiet', '--no-checkout', input.sourcePath, stagingDir]);
    await runGit(stagingDir, ['checkout', '--quiet', '--detach', input.resolvedSha]);
    // Clear staged working tree (keeping only `.git`) and materialize the exact verified entries.
    const existingNames = await readdir(stagingDir);
    for (const name of existingNames) {
      if (name === '.git') continue;
      await rm(path.join(stagingDir, name), { recursive: true, force: true });
    }
    for (const entry of input.captured) {
      const target = path.join(stagingDir, entry.relPath);
      if (entry.kind === 'dir') {
        await mkdir(target, { recursive: true });
      } else if (entry.kind === 'file') {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, entry.content!);
        if (entry.mode !== undefined) await chmod(target, entry.mode);
      } else if (entry.kind === 'symlink') {
        await mkdir(path.dirname(target), { recursive: true });
        await symlink(entry.linkTarget!, target);
      }
    }
    const canonicalStaging = await canonicalDirectory(stagingDir, 'skills snapshot');
    const stagedPorcelain = (
      await runGit(canonicalStaging, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    ).stdout;
    const stagedDirty = stagedPorcelain.length > 0;
    const { digest: stagedDigest } = await computeCheckoutDigest({
      canonicalPath: canonicalStaging,
      resolvedSha: input.resolvedSha,
      treeSha: input.treeSha,
      dirty: stagedDirty,
      bounds: input.bounds,
    });
    if (stagedDirty !== input.dirty || stagedDigest !== input.digest) {
      throw new Error(
        `Skills snapshot verification mismatch while freezing "${input.sourcePath}" (expected dirty=${input.dirty} digest=${input.digest}, staged dirty=${stagedDirty} digest=${stagedDigest}); retry once the checkout is quiescent.`,
      );
    }
    await protectTreeReadOnly(stagingDir);
    const receipt: SnapshotReceipt = {
      schemaVersion: 1,
      mode: 'path',
      resolvedSha: input.resolvedSha,
      treeSha: input.treeSha,
      dirty: input.dirty,
      digest: input.digest,
      materializedAt: new Date().toISOString(),
    };
    try {
      await rename(stagingDir, snapshotDir);
      await writeSnapshotReceipt(snapshotReceiptPath(snapshotDir), receipt);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EACCES') {
        const raced = await inspectSnapshotCache(snapshotDir, expected, input.bounds);
        if (raced.state === 'valid') {
          await removeProtectedSkillsSnapshot(stagingDir);
          return canonicalDirectory(snapshotDir, 'skills snapshot');
        }
        if (raced.state === 'stale') {
          throw new Error(
            `Skills snapshot cache entry "${snapshotDir}" is stale or mutated (${raced.reason}); remove the corrupted cache directory and receipt, then retry.`,
            { cause: error },
          );
        }
      }
      throw error;
    }
    return canonicalDirectory(snapshotDir, 'skills snapshot');
  } catch (error) {
    await removeProtectedSkillsSnapshot(stagingDir);
    throw error;
  }
}

/**
 * Resolve and fail-closed validate a per-run local Skills source override without
 * mutating the shared node-wide `METAMASK_SKILLS_DIR` checkout, freezing the verified
 * bytes into a protected read-only snapshot for all downstream consumers.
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
  const cacheRoot = options.cacheRoot ?? path.join(farmslotRoot(), '.farm-cache');
  const walkBounds: TreeWalkBounds = {
    ...(options.maxTreeEntries !== undefined ? { maxTreeEntries: options.maxTreeEntries } : {}),
    ...(options.treeWalkTimeoutMs !== undefined
      ? { treeWalkTimeoutMs: options.treeWalkTimeoutMs }
      : {}),
  };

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
    const { digest, captured } = await computeCheckoutDigest({
      canonicalPath,
      resolvedSha,
      treeSha,
      dirty,
      captureEntries: true,
      bounds: walkBounds,
    });
    const frozenPath = await materializeProtectedPathSnapshot({
      sourcePath: canonicalPath,
      resolvedSha,
      treeSha,
      dirty,
      digest,
      captured: captured ?? [],
      cacheRoot,
      bounds: walkBounds,
    });
    return {
      mode: 'path',
      ...(normalized.ref ? { requestedRef: normalized.ref } : {}),
      resolvedPath: frozenPath,
      resolvedSha,
      dirty,
      digest,
    };
  }

  // Ref-only mode: resolve against baseSkillsDir and materialize an isolated read-only snapshot.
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
  const { snapshotPath, digest } = await materializeReadOnlyRefSnapshot(
    canonicalBase,
    resolvedSha,
    treeSha,
    cacheRoot,
    walkBounds,
  );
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
 * branch refs against a detached snapshot; verifies exact HEAD SHA, dirty state, full-tree
 * byte digest, and sibling materialization receipt when present.
 */
export function verifyResolvedSkillsSourceOverride(
  expected: RunSkillsSourceOverride,
  options: Pick<
    ResolveSkillsSourceOverrideOptions,
    'maxTreeEntries' | 'treeWalkTimeoutMs'
  > = {},
): Promise<RunSkillsSourceOverride> {
  return withHostOperation(verifyOperation, async () => {
    const label = expected.mode === 'ref' ? 'skills snapshot' : 'skillsSourceOverride.path';
    const canonicalPath = await canonicalDirectory(expected.resolvedPath, label);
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
      bounds: {
        ...(options.maxTreeEntries !== undefined ? { maxTreeEntries: options.maxTreeEntries } : {}),
        ...(options.treeWalkTimeoutMs !== undefined
          ? { treeWalkTimeoutMs: options.treeWalkTimeoutMs }
          : {}),
      },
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
    const receipt = await readSnapshotReceipt(snapshotReceiptPath(canonicalPath));
    if (receipt !== 'missing') {
      if (
        receipt === 'invalid' ||
        receipt.resolvedSha !== expected.resolvedSha ||
        receipt.dirty !== expected.dirty ||
        receipt.digest !== expected.digest
      ) {
        throw new Error(
          `Skills snapshot receipt mismatch for ${canonicalPath}; refusing fail-closed.`,
        );
      }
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

/**
 * Return project slots that reside on the local gateway host (eligible for local Skills overrides)
 * along with any distinct `METAMASK_SKILLS_DIR` values configured on those local pools.
 */
export async function localSkillsOverrideAllowedSlots(
  project: string,
  allowedSlots?: readonly string[],
): Promise<{ hasProjectSlots: boolean; localSlotIds: string[]; baseSkillsDirs: string[] }> {
  const allowed = allowedSlots && allowedSlots.length > 0 ? new Set(allowedSlots) : null;
  const pools = await loadPoolConfigs(currentFarmPaths('gateway').pool);
  let hasProjectSlots = false;
  const localSlotIds: string[] = [];
  const baseSkillsDirs = new Set<string>();
  for (const pool of pools) {
    const poolIsLocal = isLocal(pool.host, pool.machine);
    let firstLocalSlotId: string | undefined;
    for (const slot of pool.slots ?? []) {
      const slotProject = slot.project ?? pool.project;
      if (slotProject !== project) continue;
      if (allowed && !allowed.has(slot.id)) continue;
      hasProjectSlots = true;
      if (poolIsLocal) {
        localSlotIds.push(slot.id);
        if (!firstLocalSlotId) firstLocalSlotId = slot.id;
      }
    }
    if (firstLocalSlotId) {
      const slotVars = await loadSlotVars(firstLocalSlotId);
      const configuredSkillsDir =
        slotVars.machineEnv?.METAMASK_SKILLS_DIR?.trim() ||
        process.env.METAMASK_SKILLS_DIR?.trim();
      if (configuredSkillsDir) baseSkillsDirs.add(configuredSkillsDir);
    }
  }
  return { hasProjectSlots, localSlotIds, baseSkillsDirs: [...baseSkillsDirs] };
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
