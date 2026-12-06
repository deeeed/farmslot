import { diffArtifactCandidate } from '@farmslot/protocol';
import {
  type DiffHunk,
  type DiffLine,
  type ParsedUnifiedDiffFile,
  parseUnifiedDiffWithHunks,
} from '@farmslot/protocol/unified-diff';

export type DiffFileEntry = ParsedUnifiedDiffFile;
export type { DiffHunk, DiffLine };

export type DiffFileFilter = 'all' | 'source' | 'tests' | 'docs' | 'config';

export function parseUnifiedDiff(diffText: string): DiffFileEntry[] {
  return parseUnifiedDiffWithHunks(diffText);
}

export function filterDiffFiles(
  files: DiffFileEntry[],
  filter: DiffFileFilter,
  query: string,
): DiffFileEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  return files.filter((file) => {
    if (filter !== 'all' && fileCategory(file.path) !== filter) return false;
    if (!normalizedQuery) return true;
    return file.path.toLowerCase().includes(normalizedQuery);
  });
}

export function fileCategory(path: string): Exclude<DiffFileFilter, 'all'> {
  const lower = path.toLowerCase();
  if (/(__tests__|\.test\.|\.spec\.|\/test\/|\/tests\/)/.test(lower)) return 'tests';
  if (/\.(md|mdx|txt|rst)$/.test(lower) || lower.includes('/docs/')) return 'docs';
  if (/\.(json|ya?ml|toml|lock|config\.[jt]s|config\.mjs|plist|gradle|properties)$/.test(lower)) {
    return 'config';
  }
  return 'source';
}

export { diffArtifactCandidate };

export function diffFocusedFilePathFromRequest(
  requestedPath: string | null | undefined,
  artifacts: Array<{ path: string; purpose?: string }>,
) {
  const normalizedPath = requestedPath?.trim() ?? '';
  if (!normalizedPath) return '';
  if (diffArtifactCandidate([{ path: normalizedPath }])) return '';
  if (artifacts.some((artifact) => artifact.path === normalizedPath)) return '';
  return normalizedPath;
}
