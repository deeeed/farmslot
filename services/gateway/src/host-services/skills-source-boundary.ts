import type { createHash } from 'node:crypto';
import { lstat, opendir, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const SKILLS_BOUNDARY_DIR_MARKERS = [
  'skills',
  'templates',
  'plugins',
  '.claude-plugin',
] as const;
export const SKILLS_BOUNDARY_FILE_MARKERS = ['SKILL.md'] as const;
export const SKILLS_BOUNDARY_MARKERS = [
  ...SKILLS_BOUNDARY_DIR_MARKERS,
  ...SKILLS_BOUNDARY_FILE_MARKERS,
] as const;

export interface SkillsBoundaryBounds {
  maxTreeEntries?: number;
  treeWalkTimeoutMs?: number;
}

function isWithinRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

async function hasDomainSkillsDirectory(
  dir: string,
  maxEntries: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const checkDeadline = (): void => {
    if (Date.now() > deadline) {
      throw new Error(
        `Skills override boundary check exceeded the ${timeoutMs}ms traversal deadline.`,
      );
    }
  };
  checkDeadline();
  const domainsDir = path.join(dir, 'domains');
  try {
    const domainsStat = await lstat(domainsDir);
    if (!domainsStat.isDirectory()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const handle = await opendir(domainsDir);
  try {
    let scanned = 0;
    while (true) {
      checkDeadline();
      const dirent = await handle.read();
      if (!dirent) break;
      if (++scanned > maxEntries) {
        throw new Error(`Skills override boundary check exceeds the ${maxEntries} entry limit.`);
      }
      if (!dirent.isDirectory()) continue;
      try {
        const skillsStat = await lstat(path.join(domainsDir, dirent.name, 'skills'));
        if (skillsStat.isDirectory()) return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        throw error;
      }
    }
  } finally {
    await handle.close();
  }
  return false;
}

async function hasRealBoundaryMarker(dir: string): Promise<boolean> {
  for (const marker of SKILLS_BOUNDARY_DIR_MARKERS) {
    try {
      const markerStat = await lstat(path.join(dir, marker));
      if (markerStat.isDirectory()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  for (const marker of SKILLS_BOUNDARY_FILE_MARKERS) {
    try {
      const markerStat = await lstat(path.join(dir, marker));
      if (markerStat.isFile()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  return false;
}

export async function assertSkillsSourceBoundary(
  dir: string,
  label: string,
  bounds?: SkillsBoundaryBounds,
): Promise<void> {
  if (await hasRealBoundaryMarker(dir)) return;
  const maxEntries = bounds?.maxTreeEntries ?? 10_000;
  const timeoutMs = bounds?.treeWalkTimeoutMs ?? 10_000;
  if (await hasDomainSkillsDirectory(dir, maxEntries, timeoutMs)) return;
  throw new Error(
    `${label} (${dir}) does not expose a recognized Skills source boundary (expected one of: ${SKILLS_BOUNDARY_MARKERS.join(', ')}, domains/*/skills).`,
  );
}

export async function hashSymlinkEntry(input: {
  canonicalPath: string;
  fullPath: string;
  relPath: string;
  totalBytes: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  readFileContent: (filePath: string) => Promise<Buffer>;
  hash: ReturnType<typeof createHash>;
  onSymlink?: (relPath: string, linkTarget: string) => void;
}): Promise<number> {
  const linkTarget = await readlink(input.fullPath);
  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(input.fullPath);
  } catch (error) {
    throw new Error(
      `Skills override contains an unresolvable symlink "${input.relPath}" -> "${linkTarget}"; refusing fail-closed.`,
      { cause: error },
    );
  }
  if (!isWithinRoot(input.canonicalPath, resolvedTarget)) {
    throw new Error(
      `Skills override symlink "${input.relPath}" escapes the checkout root (${resolvedTarget}); refusing fail-closed.`,
    );
  }
  const targetRel = path.relative(input.canonicalPath, resolvedTarget);
  if (targetRel === '.git' || targetRel.startsWith(`.git${path.sep}`)) {
    throw new Error(
      `Skills override symlink "${input.relPath}" targets .git (${targetRel}); refusing fail-closed.`,
    );
  }
  const targetStat = await stat(resolvedTarget);
  if (targetStat.isDirectory()) {
    // Do not recurse into symlinked directories; their canonical path is hashed separately.
    input.hash.update(`symlink-dir:${input.relPath}:${linkTarget}:${targetRel}\n`, 'utf8');
    input.onSymlink?.(input.relPath, linkTarget);
    return 0;
  }
  if (!targetStat.isFile()) {
    throw new Error(
      `Skills override symlink "${input.relPath}" does not point to a regular file or directory; refusing fail-closed.`,
    );
  }
  if (targetStat.size > input.maxFileBytes) {
    throw new Error(
      `Skills override file "${input.relPath}" exceeds the ${input.maxFileBytes} byte digest limit.`,
    );
  }
  if (input.totalBytes + targetStat.size > input.maxTotalBytes) {
    throw new Error(
      `Skills override content exceeds the ${input.maxTotalBytes} byte digest limit.`,
    );
  }
  const content = await input.readFileContent(resolvedTarget);
  input.hash.update(`symlink:${input.relPath}:${linkTarget}:${content.length}\n`, 'utf8');
  input.hash.update(content);
  input.hash.update('\n', 'utf8');
  input.onSymlink?.(input.relPath, linkTarget);
  return targetStat.size;
}
