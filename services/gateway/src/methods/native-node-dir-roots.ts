import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import type { RawPoolJson } from '../core/config.js';

export interface ResolveNodeAllowedRootsInput {
  pools?: readonly Pick<RawPoolJson, 'allowed_roots' | 'allowedRoots'>[];
  repoPaths?: readonly string[];
  homeDirectory?: string;
  includeHome: boolean;
}

export function normalizeNodeDirectoryPath(rawPath: string, homeDirectory?: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    if (!homeDirectory || !isAbsolute(homeDirectory)) return null;
    const rest = trimmed === '~' ? '' : trimmed.slice(2).replace(/^\/+/, '');
    return resolve(rest ? join(homeDirectory, rest) : homeDirectory);
  }
  if (!isAbsolute(trimmed)) return null;
  return resolve(trimmed);
}

export function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const target = resolve(targetPath);
  const root = resolve(rootPath);
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

export function isPathWithinAnyRoot(targetPath: string, roots: readonly string[]): boolean {
  return roots.some((root) => isPathWithinRoot(targetPath, root));
}

export function shouldExposeChildDir(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.startsWith('.')) return false;
  return !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

export function addUniquePath(target: string[], seen: Set<string>, value: string | null): void {
  if (!value || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

function configuredPoolRoots(
  pools: readonly Pick<RawPoolJson, 'allowed_roots' | 'allowedRoots'>[] | undefined,
  homeDirectory: string | undefined,
): string[] {
  const explicit: string[] = [];
  const seen = new Set<string>();
  for (const pool of pools ?? []) {
    const rawList = [
      ...(Array.isArray(pool.allowedRoots) ? pool.allowedRoots : []),
      ...(Array.isArray(pool.allowed_roots) ? pool.allowed_roots : []),
    ];
    for (const entry of rawList) {
      if (typeof entry !== 'string') continue;
      addUniquePath(explicit, seen, normalizeNodeDirectoryPath(entry, homeDirectory));
    }
  }
  return explicit;
}

/**
 * Compute authorized browsable directory roots for a node.
 * Explicit pool `allowedRoots` / `allowed_roots` override defaults; otherwise defaults
 * to configured slot repository parent directories plus `homeDirectory` when permitted.
 */
export function resolveNodeAllowedRoots(input: ResolveNodeAllowedRootsInput): string[] {
  const normalizedHome =
    input.homeDirectory && isAbsolute(input.homeDirectory)
      ? resolve(input.homeDirectory)
      : undefined;
  const explicit = configuredPoolRoots(input.pools, normalizedHome);
  if (explicit.length > 0) return explicit;

  const roots: string[] = [];
  const seen = new Set<string>();
  for (const rawRepo of input.repoPaths ?? []) {
    const normalizedRepo = normalizeNodeDirectoryPath(rawRepo, normalizedHome);
    if (!normalizedRepo || normalizedRepo === sep) continue;
    const parent = dirname(normalizedRepo);
    if (parent && parent !== sep) addUniquePath(roots, seen, parent);
  }
  if (input.includeHome && normalizedHome && normalizedHome !== sep) {
    addUniquePath(roots, seen, normalizedHome);
  }
  return roots;
}
