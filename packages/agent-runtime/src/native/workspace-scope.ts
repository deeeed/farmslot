import path from 'node:path';

import type { NativeWorkspaceChangesResult, NativeWorkspaceDiffScope } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { NativeSessionMethodError } from './method-error.js';
import { WORKSPACE_TEXT_LIMIT } from './workspace-files.js';

export const WORKSPACE_CHANGE_LIMIT = 500;
export const STATUS_OUTPUT_LIMIT = 8 * WORKSPACE_TEXT_LIMIT;
const MAX_AVAILABLE_BASE_REFS = 12;
const PRIORITY_REF_PATTERNS = [
  'refs/remotes/origin/HEAD',
  'refs/remotes/origin/main',
  'refs/remotes/origin/master',
  'refs/remotes/upstream/main',
  'refs/remotes/upstream/master',
  'refs/heads/main',
  'refs/heads/master',
  'refs/heads/develop',
] as const;
const PRIORITY_BASE_REFS = [
  'origin/main',
  'origin/master',
  'upstream/main',
  'upstream/master',
  'main',
  'master',
  'develop',
] as const;

export interface NativeWorkspaceDiffOptions {
  scope?: NativeWorkspaceDiffScope;
  baseRef?: string;
}

export type WorkspaceGitRunner = (
  cwd: string,
  args: string[],
  maxBuffer?: number,
  env?: Record<string, string>,
  input?: string,
) => Promise<string>;

/** Delegates baseRef syntax validation to the canonical protocol workspace-params validator. */
export function assertSafeBaseRefSyntax(value: unknown): string {
  try {
    const query = resourceQuery(
      'native.session.workspace.changes',
      { sessionId: 'ref-validation', scope: 'branch', baseRef: value },
      'ref-validation',
    );
    const validated = (query.params as { baseRef?: string }).baseRef;
    if (!validated) {
      throw new NativeSessionMethodError('INVALID_PARAMS', 'baseRef must be a valid Git ref');
    }
    return validated;
  } catch (error) {
    if (error instanceof NativeSessionMethodError) throw error;
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      error instanceof Error ? error.message : 'Invalid Git baseRef',
    );
  }
}

export function parseWorkspaceScopeParams(
  params: Record<string, unknown>,
): NativeWorkspaceDiffOptions {
  const rawScope = params.scope;
  if (rawScope !== undefined && rawScope !== 'working-tree' && rawScope !== 'branch') {
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'scope must be either "working-tree" or "branch"',
    );
  }
  const scope: NativeWorkspaceDiffScope | undefined = rawScope;
  if (params.baseRef !== undefined) {
    if (scope !== 'branch') {
      throw new NativeSessionMethodError('INVALID_PARAMS', 'baseRef requires scope "branch"');
    }
    return { scope, baseRef: assertSafeBaseRefSyntax(params.baseRef) };
  }
  return scope ? { scope } : {};
}

export async function validateGitBaseRef(
  cwd: string,
  rawRef: string,
  runGit: WorkspaceGitRunner,
): Promise<string> {
  const ref = assertSafeBaseRefSyntax(rawRef);
  try {
    await runGit(cwd, ['check-ref-format', '--allow-onelevel', ref]);
  } catch (error) {
    // Git exits 1 for syntactically invalid ref names; preserve unexpected exec failures.
    if ((error as { code?: unknown }).code === 1) {
      throw new NativeSessionMethodError('INVALID_PARAMS', `Invalid Git base ref "${ref}"`);
    }
    throw error;
  }
  return ref;
}

interface ParsedRefLine {
  isHead: boolean;
  fullName: string;
  shortName: string;
  symref: string;
}

function parseForEachRefLines(raw: string): ParsedRefLine[] {
  const rows: ParsedRefLine[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [headMark, fullName = '', shortName = '', symref = ''] = line.split('\t');
    if (!fullName) continue;
    rows.push({ isHead: headMark === '*', fullName, shortName, symref });
  }
  return rows;
}

/**
 * Resolves priority base refs directly (immune to >64-branch truncation) using full refnames so
 * `refs/remotes/origin/HEAD` resolves to its target (e.g. `origin/main`) without leaking bare
 * `origin`. Fetches recent fallback refs only when requested or when no priority base ref exists.
 */
export async function detectWorkspaceBaseRefs(
  cwd: string,
  runGit: WorkspaceGitRunner,
  includeRecentExtras = false,
): Promise<{ availableBaseRefs: string[]; defaultBaseRef?: string }> {
  const priorityRaw = await runGit(cwd, [
    'for-each-ref',
    '--format=%(HEAD)\t%(refname)\t%(refname:short)\t%(symref:short)',
    ...PRIORITY_REF_PATTERNS,
  ]);
  const parsedPriority = parseForEachRefLines(priorityRaw);
  let originHeadTarget = '';
  let currentBranch = '';
  const seen = new Set<string>();
  const collected: string[] = [];

  const addRef = (row: ParsedRefLine) => {
    if (row.isHead && row.fullName.startsWith('refs/heads/')) {
      currentBranch = row.shortName;
    }
    if (row.fullName === 'refs/remotes/origin/HEAD') {
      if (row.symref && row.symref !== 'origin/HEAD' && row.symref !== 'origin') {
        originHeadTarget = row.symref;
      }
      return;
    }
    if (row.fullName.endsWith('/HEAD') || !row.shortName || seen.has(row.shortName)) return;
    seen.add(row.shortName);
    collected.push(row.shortName);
  };

  for (const row of parsedPriority) addRef(row);

  if (originHeadTarget && !seen.has(originHeadTarget)) {
    seen.add(originHeadTarget);
    collected.unshift(originHeadTarget);
  }

  if (includeRecentExtras || collected.length === 0) {
    const recentRaw = await runGit(cwd, [
      'for-each-ref',
      '--sort=-committerdate',
      `--count=${MAX_AVAILABLE_BASE_REFS + 4}`,
      '--format=%(HEAD)\t%(refname)\t%(refname:short)\t%(symref:short)',
      'refs/heads',
      'refs/remotes/origin',
      'refs/remotes/upstream',
    ]);
    for (const row of parseForEachRefLines(recentRaw)) addRef(row);
  }

  const priorityOrder = [
    ...(originHeadTarget ? [originHeadTarget] : []),
    ...PRIORITY_BASE_REFS,
  ].filter((candidate, index, list) => seen.has(candidate) && list.indexOf(candidate) === index);
  const rest = collected.filter((ref) => !priorityOrder.includes(ref));
  const ordered = [...priorityOrder, ...rest].slice(0, MAX_AVAILABLE_BASE_REFS);
  const defaultBaseRef =
    priorityOrder.find((ref) => ref !== currentBranch) ??
    priorityOrder[0] ??
    ordered.find((ref) => ref !== currentBranch) ??
    ordered[0];
  const availableBaseRefs = defaultBaseRef
    ? [defaultBaseRef, ...ordered.filter((ref) => ref !== defaultBaseRef)]
    : ordered;
  return { availableBaseRefs, defaultBaseRef };
}

/**
 * Resolves `merge-base(<baseRef>, HEAD)`. Returns `undefined` on an unborn branch (`HEAD` has no
 * commits yet) so callers can fall back quietly without leaking raw Git errors.
 */
export async function resolveBranchMergeBase(
  cwd: string,
  baseRef: string,
  runGit: WorkspaceGitRunner,
): Promise<string | undefined> {
  const validatedRef = await validateGitBaseRef(cwd, baseRef, runGit);
  const headCommit = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(
    (error: unknown) => {
      // Unborn branch has no HEAD commit yet.
      if ((error as { code?: unknown }).code === 1) return '';
      throw error;
    },
  );
  if (!headCommit.trim()) return undefined;
  const baseCommit = await runGit(cwd, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${validatedRef}^{commit}`,
  ]).catch((error: unknown) => {
    // Missing or non-commit ref exits with code 1.
    if ((error as { code?: unknown }).code === 1) {
      throw new NativeSessionMethodError(
        'INVALID_PARAMS',
        `Base ref "${validatedRef}" was not found in this repository.`,
      );
    }
    throw error;
  });
  if (!baseCommit.trim()) {
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      `Base ref "${validatedRef}" was not found in this repository.`,
    );
  }
  const mergeBase = await runGit(cwd, [
    'merge-base',
    '--end-of-options',
    validatedRef,
    'HEAD',
  ]).catch((error: unknown) => {
    // Unrelated histories exit with code 1.
    if ((error as { code?: unknown }).code === 1) {
      throw new NativeSessionMethodError(
        'INVALID_PARAMS',
        `No common ancestor found between HEAD and "${validatedRef}".`,
      );
    }
    throw error;
  });
  return mergeBase.trim() || undefined;
}

function confineRepoRelativePath(cwd: string, repository: string, repoRelative: string): string {
  const file = path.relative(cwd, path.join(repository, repoRelative));
  if (file === '..' || file.startsWith('../') || path.isAbsolute(file)) {
    throw new Error('Git returned a path outside the session workspace');
  }
  return file;
}

export async function collectDiffNumstat(
  cwd: string,
  repository: string,
  relative: string,
  baseCommit: string,
  runGit: WorkspaceGitRunner,
  detectRenames = false,
): Promise<Map<string, { additions: number; deletions: number }>> {
  const raw = await runGit(
    cwd,
    ['diff', '--numstat', detectRenames ? '-M' : '--no-renames', '-z', baseCommit, '--', relative],
    STATUS_OUTPUT_LIMIT,
  );
  const stats = new Map<string, { additions: number; deletions: number }>();
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (!record) continue;
    const firstTab = record.indexOf('\t');
    const secondTab = firstTab >= 0 ? record.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) continue;
    const addRaw = record.slice(0, firstTab);
    const delRaw = record.slice(firstTab + 1, secondTab);
    let repoPath = record.slice(secondTab + 1);
    if (!repoPath && detectRenames && i + 2 < tokens.length) {
      // With `-M -z`, git emits `add\tdel\t\0oldPath\0newPath\0`.
      repoPath = tokens[i + 2];
      i += 2;
    }
    if (!repoPath || addRaw === '-' || delRaw === '-') continue;
    const additions = Number(addRaw);
    const deletions = Number(delRaw);
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue;
    const file = confineRepoRelativePath(cwd, repository, repoPath);
    stats.set(file, { additions, deletions });
  }
  return stats;
}

export async function collectBranchWorkspaceChanges(
  cwd: string,
  repository: string,
  relative: string,
  mergeBase: string,
  runGit: WorkspaceGitRunner,
): Promise<{ files: NativeWorkspaceChangesResult['files']; truncated: boolean }> {
  const [trackedRaw, untrackedRaw, numstat] = await Promise.all([
    runGit(
      cwd,
      ['diff', '--name-status', '--no-renames', '-z', mergeBase, '--', relative],
      STATUS_OUTPUT_LIMIT,
    ),
    runGit(
      cwd,
      ['ls-files', '--full-name', '--others', '--exclude-standard', '-z', '--', relative],
      STATUS_OUTPUT_LIMIT,
    ),
    collectDiffNumstat(cwd, repository, relative, mergeBase, runGit),
  ]);
  const byPath = new Map<string, string>();
  const tokens = trackedRaw.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const repoPath = tokens[i + 1];
    if (!status || !repoPath) continue;
    const file = confineRepoRelativePath(cwd, repository, repoPath);
    byPath.set(file, status);
  }
  for (const repoPath of untrackedRaw.split('\0')) {
    if (!repoPath) continue;
    const file = confineRepoRelativePath(cwd, repository, repoPath);
    if (!byPath.has(file)) byPath.set(file, '??');
  }
  const sortedPaths = [...byPath.keys()].sort((a, b) => a.localeCompare(b));
  const truncated = sortedPaths.length > WORKSPACE_CHANGE_LIMIT;
  const files = sortedPaths.slice(0, WORKSPACE_CHANGE_LIMIT).map((file) => {
    const stat = numstat.get(file);
    return stat
      ? {
          path: file,
          status: byPath.get(file)!,
          additions: stat.additions,
          deletions: stat.deletions,
        }
      : { path: file, status: byPath.get(file)! };
  });
  return { files, truncated };
}

export async function isUntrackedWorkspacePath(
  cwd: string,
  relative: string,
  runGit: WorkspaceGitRunner,
): Promise<boolean> {
  const raw = await runGit(cwd, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    relative,
  ]);
  return raw.split('\0').some(Boolean);
}
