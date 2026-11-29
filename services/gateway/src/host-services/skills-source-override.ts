import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  opendir,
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
  HARDENED_GIT_ARGS,
  ISOLATED_GIT_ENV,
  parseNeutralizingConfigArgs,
} from '@farmslot/agent-runtime';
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
  /** Wall-clock deadline in ms for tree traversal, materialization, and protection. */
  treeWalkTimeoutMs?: number;
}

interface SnapshotReceipt {
  schemaVersion: 2;
  mode: 'path' | 'ref';
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
  treeDigest: string;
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
    env: ISOLATED_GIT_ENV,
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
    env: ISOLATED_GIT_ENV,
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

/**
 * Enumerate repository-configured filter/diff/merge command keys using Git's pure config reader
 * (which never spawns external commands) and build `-c` overrides neutralizing every driver
 * before running `git status`. Refuses fail-closed if a subsection name contains `=`.
 */
async function neutralizeRepoGitArgs(cwd: string): Promise<string[]> {
  const result = await execFileArgv(
    [
      'git',
      ...HARDENED_GIT_ARGS,
      '-C',
      cwd,
      'config',
      '--includes',
      '--null',
      '--name-only',
      '--get-regexp',
      '^(filter|diff|merge)\\.',
    ],
    {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: ISOLATED_GIT_ENV,
    },
  );
  if (result.exitCode === 1) return [];
  if (result.exitCode !== 0) {
    throw new GitCommandError(
      `git config inspection failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      result.exitCode,
      result.stderr,
    );
  }
  const args = parseNeutralizingConfigArgs(result.stdout);
  if (!args) {
    throw new Error(`Unexpected git config key while hardening "${cwd}".`);
  }
  return args;
}

async function runGitStatusPorcelain(cwd: string): Promise<string> {
  const neutralArgs = await neutralizeRepoGitArgs(cwd);
  const result = await execFileArgv(
    [
      'git',
      ...HARDENED_GIT_ARGS,
      ...neutralArgs,
      '-C',
      cwd,
      'status',
      '--porcelain=v1',
      '-z',
      '--ignore-submodules=all',
      '--untracked-files=all',
    ],
    {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: ISOLATED_GIT_ENV,
    },
  );
  if (result.exitCode !== 0) {
    throw new GitCommandError(
      `git status failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      result.exitCode,
      result.stderr,
    );
  }
  return result.stdout;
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
    throw new Error(`${label} (${canonicalPath}) is outside the approved Skills override root(s).`);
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
    ({ stdout } = await runGit(dir, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`,
    ]));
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

class TreeWalkBudget {
  readonly maxEntries: number;
  readonly timeoutMs: number;
  readonly deadline: number;
  entries = 0;

  constructor(
    maxEntries: number,
    timeoutMs: number,
    readonly operationLabel: string,
  ) {
    this.maxEntries = maxEntries;
    this.timeoutMs = timeoutMs;
    this.deadline = Date.now() + timeoutMs;
  }

  checkDeadline(): void {
    if (Date.now() > this.deadline) {
      throw new Error(
        `Skills override ${this.operationLabel} exceeded the ${this.timeoutMs}ms traversal deadline.`,
      );
    }
  }

  remainingMs(): number {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Skills override ${this.operationLabel} exceeded the ${this.timeoutMs}ms traversal deadline.`,
      );
    }
    return remaining;
  }

  consumeEntry(): void {
    this.entries += 1;
    if (this.entries > this.maxEntries) {
      throw new Error(
        `Skills override ${this.operationLabel} exceeds the ${this.maxEntries} entry digest limit (counting directories, files, and symlinks).`,
      );
    }
    this.checkDeadline();
  }
}

/**
 * Stream directory entries one by one via `opendir` so directories larger than the entry cap
 * or past the traversal deadline fail closed BEFORE allocating or sorting all names.
 */
async function readBoundedDirNames(
  dir: string,
  budget: TreeWalkBudget,
  options?: { skipRootGit?: boolean },
): Promise<string[]> {
  budget.checkDeadline();
  const names: string[] = [];
  const handle = await opendir(dir);
  try {
    while (true) {
      budget.checkDeadline();
      const dirent = await handle.read();
      if (!dirent) break;
      if (options?.skipRootGit && dirent.name === '.git') continue;
      budget.consumeEntry();
      names.push(dirent.name);
    }
  } finally {
    await handle.close();
  }
  return names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

async function readBoundedFile(filePath: string, budget: TreeWalkBudget): Promise<Buffer> {
  const remaining = budget.remainingMs();
  try {
    return await readFile(filePath, { signal: AbortSignal.timeout(remaining) });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error(
        `Skills override ${budget.operationLabel} exceeded the ${budget.timeoutMs}ms traversal deadline.`,
        { cause: error },
      );
    }
    throw error;
  }
}

function computeBindingDigest(dirty: boolean, treeDigest: string): string {
  return createHash('sha256')
    .update(
      `skills-binding-v4\ndirty:${dirty ? 'true' : 'false'}\ntreeDigest:${treeDigest}\n`,
      'utf8',
    )
    .digest('hex');
}

/**
 * Hash the complete consumed filesystem tree beneath `canonicalPath` (excluding only top-level
 * `.git`), covering tracked, untracked, and ignored files as well as every symlink. Streams
 * directories via `opendir` to enforce the entry cap and wall-clock deadline before buffering
 * names, and bounds every file read with `AbortSignal.timeout`. Independent of clone index or
 * `.git/info/exclude` state so original dirty provenance stays separate from working-tree integrity.
 */
async function computeCheckoutTreeDigest(input: {
  canonicalPath: string;
  resolvedSha: string;
  treeSha: string;
  captureEntries?: boolean;
  bounds?: TreeWalkBounds;
}): Promise<{ treeDigest: string; captured?: CapturedTreeEntry[] }> {
  const maxEntries = input.bounds?.maxTreeEntries ?? DEFAULT_MAX_TREE_ENTRIES;
  const timeoutMs = input.bounds?.treeWalkTimeoutMs ?? DEFAULT_TREE_WALK_TIMEOUT_MS;
  const budget = new TreeWalkBudget(maxEntries, timeoutMs, 'tree inspection');

  const hash = createHash('sha256');
  hash.update(
    ['skills-tree-v4', `sha:${input.resolvedSha}`, `tree:${input.treeSha}`, ''].join('\n'),
    'utf8',
  );

  let totalBytes = 0;
  const captured: CapturedTreeEntry[] | undefined = input.captureEntries ? [] : undefined;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const names = await readBoundedDirNames(dir, budget, { skipRootGit: relPrefix === '' });
    for (const name of names) {
      budget.checkDeadline();
      if (name === '.git') {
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
        const content = await readBoundedFile(resolvedTarget, budget);
        hash.update(`symlink:${relPath}:${linkTarget}:${content.length}\n`, 'utf8');
        hash.update(content);
        hash.update('\n', 'utf8');
        captured?.push({ kind: 'symlink', relPath, linkTarget });
        continue;
      }

      if (info.isDirectory()) {
        hash.update(`dir:${relPath}\n`, 'utf8');
        captured?.push({ kind: 'dir', relPath, mode: info.mode & 0o777 });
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
        const content = await readBoundedFile(fullPath, budget);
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
  return { treeDigest: hash.digest('hex'), ...(captured ? { captured } : {}) };
}

/**
 * Recursively strip write and group/other bits bottom-up (`mode & 0o500`) under an explicit
 * entry + deadline budget, never widening any permission bit beyond what the entry already held.
 */
async function protectTreeReadOnly(dir: string, budget: TreeWalkBudget): Promise<void> {
  const names = await readBoundedDirNames(dir, budget);
  for (const name of names) {
    budget.checkDeadline();
    const full = path.join(dir, name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await protectTreeReadOnly(full, budget);
    } else if (info.isFile()) {
      await chmod(full, info.mode & 0o500);
    }
  }
  const dirInfo = await lstat(dir);
  await chmod(dir, dirInfo.mode & 0o500);
}

/** Restore owner directory write bits top-down so a protected private snapshot can be deleted. */
async function unprotectDirectoriesWritable(dir: string): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  await chmod(dir, 0o700);
  const handle = await opendir(dir);
  try {
    while (true) {
      const dirent = await handle.read();
      if (!dirent) break;
      if (dirent.isDirectory()) {
        await unprotectDirectoriesWritable(path.join(dir, dirent.name));
      }
    }
  } finally {
    await handle.close();
  }
}

function snapshotReceiptPath(checkoutDir: string): string {
  return path.join(path.dirname(checkoutDir), 'receipt.json');
}

async function ensurePrivateSnapshotsRoot(cacheRoot: string): Promise<string> {
  const snapshotsRoot = path.join(cacheRoot, 'skills-overrides');
  try {
    const existing = await lstat(snapshotsRoot);
    if (!existing.isDirectory()) {
      throw new Error(`Skills snapshot cache root "${snapshotsRoot}" is not a directory.`);
    }
    if ((existing.mode & 0o077) !== 0) {
      await chmod(snapshotsRoot, existing.mode & 0o700);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(snapshotsRoot, { recursive: true, mode: 0o700 });
    await chmod(snapshotsRoot, 0o700);
  }
  return snapshotsRoot;
}

/**
 * Safely remove a read-only protected snapshot checkout (cleaning up its enclosing atomic
 * bundle directory when passed `<bundle>/checkout`, or removing the given directory directly).
 */
export async function removeProtectedSkillsSnapshot(targetDir: string): Promise<void> {
  let removalRoot = targetDir;
  if (path.basename(targetDir) === 'checkout') {
    const parent = path.dirname(targetDir);
    try {
      await lstat(path.join(parent, 'receipt.json'));
      removalRoot = parent;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await unprotectDirectoriesWritable(removalRoot);
  await rm(removalRoot, { recursive: true, force: true });
}

function parseSnapshotReceipt(raw: string): SnapshotReceipt | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.schemaVersion !== 2 ||
      (parsed.mode !== 'path' && parsed.mode !== 'ref') ||
      typeof parsed.resolvedSha !== 'string' ||
      !HEX_SHA1_RE.test(parsed.resolvedSha) ||
      typeof parsed.treeSha !== 'string' ||
      !HEX_SHA1_RE.test(parsed.treeSha) ||
      typeof parsed.dirty !== 'boolean' ||
      typeof parsed.treeDigest !== 'string' ||
      !HEX_SHA256_RE.test(parsed.treeDigest) ||
      typeof parsed.digest !== 'string' ||
      !HEX_SHA256_RE.test(parsed.digest) ||
      typeof parsed.materializedAt !== 'string'
    ) {
      return null;
    }
    if (computeBindingDigest(parsed.dirty, parsed.treeDigest) !== parsed.digest) {
      return null;
    }
    const receipt: SnapshotReceipt = {
      schemaVersion: 2,
      mode: parsed.mode,
      resolvedSha: parsed.resolvedSha,
      treeSha: parsed.treeSha,
      dirty: parsed.dirty,
      treeDigest: parsed.treeDigest,
      digest: parsed.digest,
      materializedAt: parsed.materializedAt,
    };
    return receipt;
  } catch {
    // Malformed receipt — caller treats cache entry as stale fail-closed.
    return null;
  }
}

async function readSnapshotReceipt(
  receiptPath: string,
): Promise<SnapshotReceipt | 'missing' | 'invalid'> {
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

type SnapshotCacheInspection =
  | { state: 'missing' }
  | { state: 'stale'; reason: string }
  | { state: 'valid'; digest: string; checkoutPath: string };

async function inspectSnapshotBundle(
  bundleDir: string,
  expected: {
    mode: 'path' | 'ref';
    resolvedSha: string;
    treeSha: string;
    dirty: boolean;
    treeDigest?: string;
    digest?: string;
  },
  bounds?: TreeWalkBounds,
): Promise<SnapshotCacheInspection> {
  let info;
  try {
    info = await lstat(bundleDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    throw new Error(
      `Failed to inspect Skills snapshot cache "${bundleDir}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  if (!info.isDirectory()) return { state: 'stale', reason: 'not a directory' };

  const receipt = await readSnapshotReceipt(path.join(bundleDir, 'receipt.json'));
  if (receipt === 'missing' || receipt === 'invalid') {
    return { state: 'stale', reason: `trusted snapshot receipt is ${receipt}` };
  }
  if (
    receipt.mode !== expected.mode ||
    receipt.resolvedSha !== expected.resolvedSha ||
    receipt.treeSha !== expected.treeSha ||
    receipt.dirty !== expected.dirty ||
    (expected.treeDigest !== undefined && receipt.treeDigest !== expected.treeDigest) ||
    (expected.digest !== undefined && receipt.digest !== expected.digest)
  ) {
    return { state: 'stale', reason: 'snapshot receipt does not match expected identity' };
  }

  const checkoutDir = path.join(bundleDir, 'checkout');
  let checkoutInfo;
  try {
    checkoutInfo = await lstat(checkoutDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'stale', reason: 'snapshot checkout directory is missing' };
    }
    throw new Error(
      `Failed to inspect Skills snapshot checkout "${checkoutDir}": ${(error as Error).message}`,
      { cause: error },
    );
  }
  if (!checkoutInfo.isDirectory()) {
    return { state: 'stale', reason: 'snapshot checkout is not a directory' };
  }

  const canonicalCheckout = await realpath(checkoutDir);
  let revOut: string;
  try {
    ({ stdout: revOut } = await runGit(canonicalCheckout, [
      'rev-parse',
      '--show-toplevel',
      'HEAD',
    ]));
  } catch (error) {
    if (isProvenCorruptRepoRevParseError(error)) {
      return { state: 'stale', reason: 'corrupt git metadata' };
    }
    throw new Error(
      `Failed to inspect Skills snapshot cache "${canonicalCheckout}": ${(error as Error).message}`,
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
  if (canonicalTopLevel !== canonicalCheckout) {
    return { state: 'stale', reason: 'git toplevel mismatch' };
  }

  if (expected.mode === 'ref') {
    // Ref snapshots must remain clean in Git status; any nonzero exit is an inspection error.
    let statusOut: string;
    try {
      statusOut = await runGitStatusPorcelain(canonicalCheckout);
    } catch (error) {
      throw new Error(
        `Failed to inspect Skills snapshot cache status "${canonicalCheckout}": ${(error as Error).message}`,
        { cause: error },
      );
    }
    if (statusOut.length > 0) {
      return { state: 'stale', reason: 'ref snapshot working tree is dirty' };
    }
  }

  // Verify complete full-tree byte digest against the trusted receipt (catches ignored files).
  const { treeDigest: actualTreeDigest } = await computeCheckoutTreeDigest({
    canonicalPath: canonicalCheckout,
    resolvedSha: expected.resolvedSha,
    treeSha: expected.treeSha,
    bounds,
  });
  if (actualTreeDigest !== receipt.treeDigest) {
    return {
      state: 'stale',
      reason: `content digest mismatch (expected ${receipt.treeDigest}, found ${actualTreeDigest})`,
    };
  }
  return { state: 'valid', digest: receipt.digest, checkoutPath: canonicalCheckout };
}

function buildProtectBudget(bounds?: TreeWalkBounds): TreeWalkBudget {
  const maxEntries = Math.max((bounds?.maxTreeEntries ?? DEFAULT_MAX_TREE_ENTRIES) * 4, 40_000);
  const timeoutMs = bounds?.treeWalkTimeoutMs ?? DEFAULT_TREE_WALK_TIMEOUT_MS;
  return new TreeWalkBudget(maxEntries, timeoutMs, 'snapshot protection');
}

async function publishBundleAtomically(input: {
  stagingBundleDir: string;
  stagingCheckoutDir: string;
  finalBundleDir: string;
  receipt: SnapshotReceipt;
  expected: {
    mode: 'path' | 'ref';
    resolvedSha: string;
    treeSha: string;
    dirty: boolean;
    treeDigest?: string;
    digest?: string;
  };
  bounds?: TreeWalkBounds;
}): Promise<{ checkoutPath: string; digest: string }> {
  const protectBudget = buildProtectBudget(input.bounds);
  await protectTreeReadOnly(input.stagingCheckoutDir, protectBudget);
  protectBudget.checkDeadline();
  await writeFile(
    path.join(input.stagingBundleDir, 'receipt.json'),
    `${JSON.stringify(input.receipt, null, 2)}\n`,
    { mode: 0o400 },
  );
  await chmod(input.stagingBundleDir, 0o500);
  try {
    // Single atomic rename publishes BOTH checkout/ and receipt.json together.
    await rename(input.stagingBundleDir, input.finalBundleDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EACCES') {
      const raced = await inspectSnapshotBundle(input.finalBundleDir, input.expected, input.bounds);
      if (raced.state === 'valid') {
        await removeProtectedSkillsSnapshot(input.stagingBundleDir);
        return {
          checkoutPath: await canonicalDirectory(raced.checkoutPath, 'skills snapshot'),
          digest: raced.digest,
        };
      }
      if (raced.state === 'stale') {
        throw new Error(
          `Skills snapshot cache entry "${input.finalBundleDir}" is stale or mutated (${raced.reason}); remove the corrupted cache bundle and retry.`,
          { cause: error },
        );
      }
    }
    throw error;
  }
  return {
    checkoutPath: await canonicalDirectory(
      path.join(input.finalBundleDir, 'checkout'),
      'skills snapshot',
    ),
    digest: input.receipt.digest,
  };
}

async function materializeReadOnlyRefSnapshot(
  baseSkillsDir: string,
  resolvedSha: string,
  treeSha: string,
  cacheRoot: string,
  bounds?: TreeWalkBounds,
): Promise<{ snapshotPath: string; digest: string }> {
  const snapshotsRoot = await ensurePrivateSnapshotsRoot(cacheRoot);
  const finalBundleDir = path.join(snapshotsRoot, `ref-${resolvedSha}`);
  const expected = { mode: 'ref' as const, resolvedSha, treeSha, dirty: false };
  const initial = await inspectSnapshotBundle(finalBundleDir, expected, bounds);
  if (initial.state === 'valid') {
    return {
      snapshotPath: await canonicalDirectory(initial.checkoutPath, 'skills snapshot'),
      digest: initial.digest,
    };
  }
  if (initial.state === 'stale') {
    throw new Error(
      `Skills snapshot cache entry "${finalBundleDir}" is stale or mutated (${initial.reason}); remove the corrupted cache bundle and retry.`,
    );
  }

  const stagingBundleDir = path.join(snapshotsRoot, `.tmp-ref-${resolvedSha}-${randomUUID()}`);
  const stagingCheckoutDir = path.join(stagingBundleDir, 'checkout');
  try {
    await mkdir(stagingBundleDir, { recursive: true, mode: 0o700 });
    // `--local --no-hardlinks` copies Git objects into independently owned inodes without
    // spawning upload-pack or sharing object inodes with baseSkillsDir.
    await runGitRaw([
      'clone',
      '--quiet',
      '--local',
      '--no-hardlinks',
      '--no-checkout',
      baseSkillsDir,
      stagingCheckoutDir,
    ]);
    await runGit(stagingCheckoutDir, ['checkout', '--quiet', '--detach', resolvedSha]);
    const { resolvedSha: actualSha } = await readHeadAndTree(stagingCheckoutDir, 'skills snapshot');
    if (actualSha !== resolvedSha) {
      throw new Error(
        `Skills snapshot checked out ${actualSha} instead of expected ${resolvedSha}.`,
      );
    }
    const canonicalStaging = await canonicalDirectory(stagingCheckoutDir, 'skills snapshot');
    await assertSkillsSourceBoundary(canonicalStaging, 'skills snapshot');
    const { treeDigest } = await computeCheckoutTreeDigest({
      canonicalPath: canonicalStaging,
      resolvedSha,
      treeSha,
      bounds,
    });
    const digest = computeBindingDigest(false, treeDigest);
    const receipt: SnapshotReceipt = {
      schemaVersion: 2,
      mode: 'ref',
      resolvedSha,
      treeSha,
      dirty: false,
      treeDigest,
      digest,
      materializedAt: new Date().toISOString(),
    };
    const published = await publishBundleAtomically({
      stagingBundleDir,
      stagingCheckoutDir,
      finalBundleDir,
      receipt,
      expected,
      bounds,
    });
    return { snapshotPath: published.checkoutPath, digest: published.digest };
  } catch (error) {
    await removeProtectedSkillsSnapshot(stagingBundleDir);
    throw error;
  }
}

/**
 * Freeze a verified path-mode checkout into a private, immutable, read-only, atomically
 * published bundle (`checkout/` + `receipt.json`) with independently owned Git objects so
 * concurrent or post-verification edits to the user's mutable checkout cannot alter consumed
 * bytes, and cleanup/protection never touches source inodes or widens source permissions.
 */
async function materializeProtectedPathSnapshot(input: {
  sourcePath: string;
  resolvedSha: string;
  treeSha: string;
  dirty: boolean;
  treeDigest: string;
  digest: string;
  captured: readonly CapturedTreeEntry[];
  cacheRoot: string;
  bounds?: TreeWalkBounds;
}): Promise<string> {
  const snapshotsRoot = await ensurePrivateSnapshotsRoot(input.cacheRoot);
  const finalBundleDir = path.join(snapshotsRoot, `path-${input.digest}`);
  const expected = {
    mode: 'path' as const,
    resolvedSha: input.resolvedSha,
    treeSha: input.treeSha,
    dirty: input.dirty,
    treeDigest: input.treeDigest,
    digest: input.digest,
  };
  const initial = await inspectSnapshotBundle(finalBundleDir, expected, input.bounds);
  if (initial.state === 'valid') {
    return canonicalDirectory(initial.checkoutPath, 'skills snapshot');
  }
  if (initial.state === 'stale') {
    throw new Error(
      `Skills snapshot cache entry "${finalBundleDir}" is stale or mutated (${initial.reason}); remove the corrupted cache bundle and retry.`,
    );
  }

  const stagingBundleDir = path.join(snapshotsRoot, `.tmp-path-${input.digest}-${randomUUID()}`);
  const stagingCheckoutDir = path.join(stagingBundleDir, 'checkout');
  const materializationBudget = new TreeWalkBudget(
    input.bounds?.maxTreeEntries ?? DEFAULT_MAX_TREE_ENTRIES,
    input.bounds?.treeWalkTimeoutMs ?? DEFAULT_TREE_WALK_TIMEOUT_MS,
    'snapshot materialization',
  );
  try {
    await mkdir(stagingBundleDir, { recursive: true, mode: 0o700 });
    await runGitRaw([
      'clone',
      '--quiet',
      '--local',
      '--no-hardlinks',
      '--no-checkout',
      input.sourcePath,
      stagingCheckoutDir,
    ]);
    await runGit(stagingCheckoutDir, ['checkout', '--quiet', '--detach', input.resolvedSha]);
    // Clear staged working tree (keeping only `.git`) and materialize the exact verified entries.
    const handle = await opendir(stagingCheckoutDir);
    try {
      while (true) {
        materializationBudget.checkDeadline();
        const dirent = await handle.read();
        if (!dirent) break;
        if (dirent.name === '.git') continue;
        await rm(path.join(stagingCheckoutDir, dirent.name), { recursive: true, force: true });
      }
    } finally {
      await handle.close();
    }
    for (const entry of input.captured) {
      materializationBudget.checkDeadline();
      const target = path.join(stagingCheckoutDir, entry.relPath);
      if (entry.kind === 'dir') {
        const dirMode = entry.mode !== undefined ? entry.mode & 0o700 : 0o700;
        await mkdir(target, { recursive: true, mode: dirMode | 0o700 });
      } else if (entry.kind === 'file') {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const fileMode = entry.mode !== undefined ? entry.mode & 0o700 : 0o600;
        await writeFile(target, entry.content!, { mode: fileMode });
        await chmod(target, fileMode);
      } else if (entry.kind === 'symlink') {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await symlink(entry.linkTarget!, target);
      }
    }
    const canonicalStaging = await canonicalDirectory(stagingCheckoutDir, 'skills snapshot');
    // Verify copied working-tree bytes match `input.treeDigest` independently of clone index /
    // `.git/info/exclude` state (original source dirty provenance stays on `receipt.dirty`).
    const { treeDigest: stagedTreeDigest } = await computeCheckoutTreeDigest({
      canonicalPath: canonicalStaging,
      resolvedSha: input.resolvedSha,
      treeSha: input.treeSha,
      bounds: input.bounds,
    });
    if (stagedTreeDigest !== input.treeDigest) {
      throw new Error(
        `Skills snapshot verification mismatch while freezing "${input.sourcePath}" (expected treeDigest=${input.treeDigest}, staged treeDigest=${stagedTreeDigest}); retry once the checkout is quiescent.`,
      );
    }
    const receipt: SnapshotReceipt = {
      schemaVersion: 2,
      mode: 'path',
      resolvedSha: input.resolvedSha,
      treeSha: input.treeSha,
      dirty: input.dirty,
      treeDigest: input.treeDigest,
      digest: input.digest,
      materializedAt: new Date().toISOString(),
    };
    const published = await publishBundleAtomically({
      stagingBundleDir,
      stagingCheckoutDir,
      finalBundleDir,
      receipt,
      expected,
      bounds: input.bounds,
    });
    return published.checkoutPath;
  } catch (error) {
    await removeProtectedSkillsSnapshot(stagingBundleDir);
    throw error;
  }
}

/**
 * Resolve and fail-closed validate a per-run local Skills source override without
 * mutating the shared node-wide `METAMASK_SKILLS_DIR` checkout, freezing the verified
 * bytes into a protected read-only snapshot bundle for all downstream consumers.
 */
export function resolveSkillsSourceOverride(
  input: SkillsSourceOverride,
  options: ResolveSkillsSourceOverrideOptions = {},
): Promise<RunSkillsSourceOverride> {
  return withHostOperation(resolveOperation, () =>
    resolveSkillsSourceOverrideInner(input, options),
  );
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
    const porcelainZ = await runGitStatusPorcelain(canonicalPath);
    const dirty = porcelainZ.length > 0;
    const { treeDigest, captured } = await computeCheckoutTreeDigest({
      canonicalPath,
      resolvedSha,
      treeSha,
      captureEntries: true,
      bounds: walkBounds,
    });
    const digest = computeBindingDigest(dirty, treeDigest);
    const frozenPath = await materializeProtectedPathSnapshot({
      sourcePath: canonicalPath,
      resolvedSha,
      treeSha,
      dirty,
      treeDigest,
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
 * branch refs against a detached snapshot; verifies exact HEAD SHA, trusted atomic bundle
 * receipt, full-tree byte digest, and (for ref snapshots) clean Git status.
 */
export function verifyResolvedSkillsSourceOverride(
  expected: RunSkillsSourceOverride,
  options: Pick<ResolveSkillsSourceOverrideOptions, 'maxTreeEntries' | 'treeWalkTimeoutMs'> = {},
): Promise<RunSkillsSourceOverride> {
  return withHostOperation(verifyOperation, async () => {
    const label = expected.mode === 'ref' ? 'skills snapshot' : 'skillsSourceOverride.path';
    const canonicalPath = await canonicalDirectory(expected.resolvedPath, label);
    await assertGitCheckoutRoot(canonicalPath, label);
    await assertSkillsSourceBoundary(canonicalPath, label);
    const { resolvedSha, treeSha } = await readHeadAndTree(canonicalPath, label);
    const receipt = await readSnapshotReceipt(snapshotReceiptPath(canonicalPath));
    if (receipt === 'missing' || receipt === 'invalid') {
      throw new Error(
        `Skills snapshot receipt is ${receipt} for ${canonicalPath}; refusing fail-closed.`,
      );
    }
    if (expected.mode === 'ref') {
      const porcelainZ = await runGitStatusPorcelain(canonicalPath);
      if (porcelainZ.length > 0) {
        throw new Error(
          `Skills source override drifted from its recorded binding (${canonicalPath}): ref snapshot working tree is dirty.`,
        );
      }
    }
    const { treeDigest } = await computeCheckoutTreeDigest({
      canonicalPath,
      resolvedSha,
      treeSha,
      bounds: {
        ...(options.maxTreeEntries !== undefined ? { maxTreeEntries: options.maxTreeEntries } : {}),
        ...(options.treeWalkTimeoutMs !== undefined
          ? { treeWalkTimeoutMs: options.treeWalkTimeoutMs }
          : {}),
      },
    });
    const actualDigest = computeBindingDigest(receipt.dirty, treeDigest);
    if (
      resolvedSha !== expected.resolvedSha ||
      receipt.mode !== expected.mode ||
      receipt.resolvedSha !== expected.resolvedSha ||
      receipt.treeSha !== treeSha ||
      receipt.dirty !== expected.dirty ||
      receipt.treeDigest !== treeDigest ||
      receipt.digest !== expected.digest ||
      actualDigest !== expected.digest
    ) {
      throw new Error(
        `Skills source override drifted from its recorded binding (${canonicalPath}): expected sha=${expected.resolvedSha} dirty=${expected.dirty} digest=${expected.digest}, found sha=${resolvedSha} dirty=${receipt.dirty} digest=${actualDigest}. Create a new run to consume updated Skills bytes.`,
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
        slotVars.machineEnv?.METAMASK_SKILLS_DIR?.trim() || process.env.METAMASK_SKILLS_DIR?.trim();
      if (configuredSkillsDir) baseSkillsDirs.add(configuredSkillsDir);
    }
  }
  return { hasProjectSlots, localSlotIds, baseSkillsDirs: [...baseSkillsDirs] };
}

/**
 * Resolve a requested override against the Skills checkout of its placement: the explicit
 * slot when `slotVars` is given, otherwise the project's eligible local slots. Shared by
 * run creation and eval trial admission so both bind the same base checkout and refusals.
 */
export async function resolveSkillsSourceOverrideForPlacement(
  input: SkillsSourceOverride,
  placement: { project: string; allowedSlots?: readonly string[]; slotVars?: SlotVars },
): Promise<RunSkillsSourceOverride> {
  const { slotVars } = placement;
  let baseSkillsDir: string | undefined;
  if (slotVars) {
    assertSkillsOverrideSlotHostCompatible(slotVars, {
      resolvedPath: input.path ?? slotVars.machineEnv?.METAMASK_SKILLS_DIR ?? '',
    });
    if (input.path) {
      await assertSkillsOverrideDisjointFromSlotRepo(slotVars.remoteRepo, {
        resolvedPath: input.path,
      });
    }
    baseSkillsDir = slotVars.machineEnv?.METAMASK_SKILLS_DIR;
  } else {
    const { hasProjectSlots, localSlotIds, baseSkillsDirs } = await localSkillsOverrideAllowedSlots(
      placement.project,
      placement.allowedSlots,
    );
    if (hasProjectSlots && localSlotIds.length === 0) {
      throw new Error(
        `Local skillsSourceOverride requires a slot on the gateway host, but project "${placement.project}" has no eligible local slots.`,
      );
    }
    if (!input.path) {
      if (baseSkillsDirs.length > 1) {
        throw new Error(
          `Eligible local pools for project "${placement.project}" configure conflicting METAMASK_SKILLS_DIR values (${baseSkillsDirs.join(', ')}); pass an explicit slotId or skillsSourceOverride.path.`,
        );
      }
      baseSkillsDir = baseSkillsDirs[0];
    }
  }
  return resolveSkillsSourceOverride(input, { baseSkillsDir });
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
