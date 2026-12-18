import type { NativeWorkspaceChangesResult, NativeWorkspaceListResult } from '@farmslot/protocol';

import { isMarkdownFilePath } from '../../shared/workspace-file-preview.js';
import { updateSlotViewTreeChildren } from '../../slot-view/slot-view-tree-model.js';
import type { FileEntry } from '../../workspace/file-tree.js';

export type NativeGitStatus = 'M' | 'A' | 'D' | '?' | 'R';

export interface DiffStat {
  additions: number;
  deletions: number;
}

/** Extensions previewed as rendered Markdown. */
export function isMarkdownPath(path: string): boolean {
  return isMarkdownFilePath(path);
}

/** Extensions previewed as lazy-loaded delimited tables (.csv / .tsv). */
export function isTabularFilePath(path: string): boolean {
  return /\.(?:csv|tsv)$/i.test(path);
}

/** Returns ordered ancestor directory paths from `rootDirectory` down to `targetPath`'s parent. */
export function ancestorDirectories(targetPath: string, rootDirectory = '.'): string[] {
  const cleaned = targetPath.replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned === '.') return [];
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length <= 1) return [];
  const root = rootDirectory === '.' ? '' : rootDirectory.replace(/^\/+|\/+$/g, '');
  const ancestors: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    const dir = segments.slice(0, i).join('/');
    if (!root || dir.startsWith(`${root}/`)) {
      ancestors.push(dir);
    }
  }
  return ancestors;
}

/** Maps git porcelain status strings (`??`, `AM`, `M`, `D`, `R`, ...) to single-letter badges. */
export function normalizeGitStatus(status: string): NativeGitStatus {
  const trimmed = status.trim().toUpperCase();
  if (trimmed.includes('?')) return '?';
  if (trimmed.includes('D')) return 'D';
  if (trimmed.includes('R')) return 'R';
  if (trimmed === 'A' || trimmed === 'AA') return 'A';
  return 'M';
}

/** Distinct color palette for Changes rows (`A` green, `M` amber, `D` red, `?` blue, `R` violet). */
export function changeStatusColor(status: string): string {
  switch (normalizeGitStatus(status)) {
    case 'A':
      return '#22c55e';
    case 'M':
      return '#f59e0b';
    case 'D':
      return '#ef4444';
    case '?':
      return '#38bdf8';
    case 'R':
      return '#a78bfa';
  }
}

export function toFileEntries(entries: NativeWorkspaceListResult['entries']): FileEntry[] {
  return entries.map((entry) => ({
    name: entry.name,
    path: entry.path,
    type: entry.directory ? 'directory' : 'file',
    ...(entry.ignored ? { ignored: true } : {}),
  }));
}

export function buildGitStatusMap(
  changes?: NativeWorkspaceChangesResult,
): Map<string, NativeGitStatus> {
  const map = new Map<string, NativeGitStatus>();
  for (const file of changes?.files ?? []) {
    map.set(file.path, normalizeGitStatus(file.status));
  }
  return map;
}

function retainChildSubtrees(previous: readonly FileEntry[], incoming: FileEntry[]): FileEntry[] {
  const byPath = new Map(previous.map((row) => [row.path, row]));
  return incoming.map((entry) => {
    const old = byPath.get(entry.path);
    return !entry.children && old?.children ? { ...entry, children: old.children } : entry;
  });
}

/**
 * Merges a directory listing into the existing tree while retaining previously opened subtrees.
 * When `isRoot` is true (listing `host.directory`), replaces top-level rows while keeping nested
 * subtrees; when `isRoot` is false and the target folder is not in `existing`, returns `existing`
 * unchanged so a late expansion never clobbers the root tree.
 */
export function mergeTreeChildren(
  existing: FileEntry[],
  directory: string,
  incoming: FileEntry[],
  isRoot = directory === '.',
): FileEntry[] {
  if (isRoot) {
    return retainChildSubtrees(existing, incoming);
  }
  const existingTarget = findEntry(existing, directory);
  if (!existingTarget) return existing;
  const mergedIncoming = existingTarget.children
    ? retainChildSubtrees(existingTarget.children, incoming)
    : incoming;
  return updateSlotViewTreeChildren(existing, directory, mergedIncoming);
}

function findEntry(entries: readonly FileEntry[], targetPath: string): FileEntry | undefined {
  for (const entry of entries) {
    if (entry.path === targetPath) return entry;
    if (entry.children && targetPath.startsWith(`${entry.path}/`)) {
      const match = findEntry(entry.children, targetPath);
      if (match) return match;
    }
  }
  return undefined;
}

/** Filters loaded file tree nodes by case-insensitive substring on path/name in O(N). */
export function filterFileTree(entries: readonly FileEntry[], query: string): FileEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  const filtered: FileEntry[] = [];
  for (const entry of entries) {
    const selfMatches =
      entry.name.toLowerCase().includes(needle) || entry.path.toLowerCase().includes(needle);
    if (entry.type === 'directory') {
      const childMatches = entry.children ? filterFileTree(entry.children, needle) : [];
      if (selfMatches || childMatches.length > 0) {
        filtered.push(
          childMatches.length > 0 ? { ...entry, children: childMatches } : { ...entry },
        );
      }
    } else if (selfMatches) {
      filtered.push(entry);
    }
  }
  return filtered;
}

export function filterChangedFiles<T extends { path: string }>(
  files: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...files];
  return files.filter((file) => file.path.toLowerCase().includes(needle));
}

export function splitFilePath(filePath: string): { dir: string; base: string } {
  const slash = filePath.lastIndexOf('/');
  if (slash < 0) return { dir: '', base: filePath };
  return {
    dir: filePath.slice(0, slash + 1),
    base: filePath.slice(slash + 1),
  };
}

export function parseDiffStats(diff: string): DiffStat {
  let additions = 0;
  let deletions = 0;
  if (!diff) return { additions, deletions };
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

export function countContentLines(content: string): number {
  if (!content) return 0;
  let count = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) count++;
  }
  return content.endsWith('\n') ? count - 1 : count;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(content: string): number {
  return utf8Encoder.encode(content).byteLength;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
