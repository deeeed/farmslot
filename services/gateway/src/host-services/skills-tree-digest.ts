import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { hashSymlinkEntry } from './skills-source-boundary.js';

const MAX_TREE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TREE_TOTAL_BYTES = 64 * 1024 * 1024;
const DIGEST_IO_CONCURRENCY = 16;
/** Plan entries hashed per batch: bounds the file bytes held between reads and hashing. */
const DIGEST_HASH_BATCH = 64;

export function isWithinRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export interface CapturedTreeEntry {
  kind: 'dir' | 'file' | 'symlink';
  relPath: string;
  mode?: number;
  content?: Buffer;
  linkTarget?: string;
}

export interface TreeWalkBounds {
  maxTreeEntries?: number;
  treeWalkTimeoutMs?: number;
}

export class TreeWalkBudget {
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
export async function readBoundedDirNames(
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
  return withReadDeadline(budget, (signal) => readFile(filePath, { signal }));
}

async function withReadDeadline(
  budget: TreeWalkBudget,
  read: (signal: AbortSignal) => Promise<Buffer>,
): Promise<Buffer> {
  const remaining = budget.remainingMs();
  try {
    return await read(AbortSignal.timeout(remaining));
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

type PlannedTreeEntry =
  | { kind: 'dir'; relPath: string; mode: number }
  | { kind: 'file'; relPath: string; fullPath: string; mode: number; dev: bigint; ino: bigint }
  | { kind: 'symlink'; relPath: string; fullPath: string };

export interface PlannedTree {
  entries: PlannedTreeEntry[];
  /** sha256 over every entry's path, type, mode, size, inode, mtime and ctime (ns). */
  fingerprint: string;
  hasSymlink: boolean;
  /** Newest mtime/ctime with no sub-millisecond part (a coarse-timestamp filesystem). */
  newestCoarseChangeNs: bigint;
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Walk the consumed tree beneath `canonicalPath` (excluding only top-level `.git`) in
 * deterministic order without reading file bytes. Streams directories via `opendir` to enforce
 * the entry cap and deadline before buffering names, refuses nested `.git`, files resolving
 * outside the root, oversized content, and unsupported types, and fingerprints every entry's stat.
 */
export async function planCheckoutTree(
  canonicalPath: string,
  budget: TreeWalkBudget,
): Promise<PlannedTree> {
  const entries: PlannedTreeEntry[] = [];
  const fingerprint = createHash('sha256');
  let newestCoarseChangeNs = 0n;
  let hasSymlink = false;
  let totalBytes = 0;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const names = await readBoundedDirNames(dir, budget, { skipRootGit: relPrefix === '' });
    const nested = names.find((name) => name === '.git');
    if (nested) {
      throw new Error(
        `Skills override contains a nested git repository at "${relPrefix}/${nested}"; refusing fail-closed.`,
      );
    }
    const stats = await mapBounded(names, DIGEST_IO_CONCURRENCY, async (name) => {
      budget.checkDeadline();
      const fullPath = path.join(dir, name);
      const info = await lstat(fullPath, { bigint: true });
      return { name, fullPath, info, resolved: info.isFile() ? await realpath(fullPath) : '' };
    });
    for (const { name, fullPath, info, resolved } of stats) {
      budget.checkDeadline();
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const mode = Number(info.mode & 0o777n);
      fingerprint.update(
        `${relPath}\0${info.mode}\0${info.size}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}\n`,
        'utf8',
      );
      for (const changeNs of [info.mtimeNs, info.ctimeNs]) {
        const coarse = changeNs % 1_000_000n === 0n;
        if (coarse && changeNs > newestCoarseChangeNs) newestCoarseChangeNs = changeNs;
      }
      if (info.isSymbolicLink()) {
        hasSymlink = true;
        entries.push({ kind: 'symlink', relPath, fullPath });
      } else if (info.isDirectory()) {
        entries.push({ kind: 'dir', relPath, mode });
        await walk(fullPath, relPath);
      } else if (info.isFile()) {
        if (!isWithinRoot(canonicalPath, resolved)) {
          throw new Error(
            `Skills override file "${relPath}" resolves outside the checkout root (${resolved}); refusing fail-closed.`,
          );
        }
        const size = Number(info.size);
        if (size > MAX_TREE_FILE_BYTES) {
          throw new Error(
            `Skills override file "${relPath}" exceeds the ${MAX_TREE_FILE_BYTES} byte digest limit.`,
          );
        }
        totalBytes += size;
        if (totalBytes > MAX_TREE_TOTAL_BYTES) {
          throw new Error(
            `Skills override content exceeds the ${MAX_TREE_TOTAL_BYTES} byte digest limit.`,
          );
        }
        entries.push({ kind: 'file', relPath, fullPath, mode, dev: info.dev, ino: info.ino });
      } else {
        throw new Error(
          `Skills override contains unsupported file type at "${relPath}"; refusing fail-closed.`,
        );
      }
    }
  };

  await walk(canonicalPath, '');
  return { entries, fingerprint: fingerprint.digest('hex'), hasSymlink, newestCoarseChangeNs };
}

/**
 * Read a planned regular file without following a symlink swapped in since planning (O_NOFOLLOW)
 * or blocking on a swapped-in FIFO (O_NONBLOCK), and refuse any file whose identity changed.
 */
async function readPlannedFile(
  file: Extract<PlannedTreeEntry, { kind: 'file' }>,
  budget: TreeWalkBudget,
): Promise<Buffer> {
  const handle = await open(
    file.fullPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino) {
      throw new Error(
        `Skills override file "${file.relPath}" was replaced while it was hashed; refusing fail-closed.`,
      );
    }
    if (info.size > BigInt(MAX_TREE_FILE_BYTES)) {
      throw new Error(
        `Skills override file "${file.relPath}" exceeds the ${MAX_TREE_FILE_BYTES} byte digest limit.`,
      );
    }
    return await withReadDeadline(budget, (signal) => handle.readFile({ signal }));
  } finally {
    await handle.close();
  }
}

/**
 * Hash planned entries in plan order. File bytes are read in plan-ordered batches with bounded
 * parallelism, so at most one batch of file contents is held unless entries are being captured.
 */
export async function hashPlannedTree(input: {
  canonicalPath: string;
  resolvedSha: string;
  treeSha: string;
  plan: PlannedTree;
  budget: TreeWalkBudget;
  captured?: CapturedTreeEntry[];
}): Promise<string> {
  const { budget, captured } = input;
  const hash = createHash('sha256');
  hash.update(
    ['skills-tree-v4', `sha:${input.resolvedSha}`, `tree:${input.treeSha}`, ''].join('\n'),
    'utf8',
  );
  let totalBytes = 0;
  const { entries } = input.plan;
  for (let start = 0; start < entries.length; start += DIGEST_HASH_BATCH) {
    const batch = entries.slice(start, start + DIGEST_HASH_BATCH);
    const files = batch.flatMap((entry) => (entry.kind === 'file' ? [entry] : []));
    const contents = await mapBounded(files, DIGEST_IO_CONCURRENCY, (file) =>
      readPlannedFile(file, budget),
    );
    let fileIndex = 0;
    for (const entry of batch) {
      budget.checkDeadline();
      if (entry.kind === 'dir') {
        hash.update(`dir:${entry.relPath}\n`, 'utf8');
        captured?.push({ kind: 'dir', relPath: entry.relPath, mode: entry.mode });
      } else if (entry.kind === 'symlink') {
        totalBytes += await hashSymlinkEntry({
          canonicalPath: input.canonicalPath,
          fullPath: entry.fullPath,
          relPath: entry.relPath,
          totalBytes,
          maxFileBytes: MAX_TREE_FILE_BYTES,
          maxTotalBytes: MAX_TREE_TOTAL_BYTES,
          readFileContent: (filePath) => readBoundedFile(filePath, budget),
          hash,
          onSymlink: captured
            ? (linkRelPath, linkTarget) =>
                captured.push({ kind: 'symlink', relPath: linkRelPath, linkTarget })
            : undefined,
        });
      } else {
        const content = contents[fileIndex];
        fileIndex += 1;
        totalBytes += content.length;
        if (totalBytes > MAX_TREE_TOTAL_BYTES) {
          throw new Error(
            `Skills override content exceeds the ${MAX_TREE_TOTAL_BYTES} byte digest limit.`,
          );
        }
        const execFlag = entry.mode & 0o111 ? 'x' : '-';
        hash.update(`file:${entry.relPath}:${execFlag}:${content.length}\n`, 'utf8');
        hash.update(content);
        hash.update('\n', 'utf8');
        captured?.push({ kind: 'file', relPath: entry.relPath, mode: entry.mode, content });
      }
    }
  }
  return hash.digest('hex');
}
