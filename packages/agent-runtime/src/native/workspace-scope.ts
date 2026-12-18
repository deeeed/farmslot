import path from 'node:path';

import type { NativeWorkspaceChangesResult, NativeWorkspaceDiffScope } from '@farmslot/protocol';

import { NativeSessionMethodError } from './method-error.js';
import { WORKSPACE_TEXT_LIMIT } from './workspace-files.js';

export const WORKSPACE_CHANGE_LIMIT = 500;
export const STATUS_OUTPUT_LIMIT = 8 * WORKSPACE_TEXT_LIMIT;
const MAX_AVAILABLE_BASE_REFS = 12;
const INVALID_BASE_REF_RE = /[\s~^:?*[\]\\;`$&|<>()'"!]/;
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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Fast syntax check rejecting flag injection, range traversal, and shell metacharacters. */
export function assertSafeBaseRefSyntax(value: unknown): string {
  if (typeof value !== 'string')
    throw new NativeSessionMethodError('INVALID_PARAMS', 'baseRef must be a string');
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > 256)
    throw new NativeSessionMethodError('INVALID_PARAMS', 'baseRef must be a valid Git ref');
  if (
    hasControlChar(trimmed) ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    INVALID_BASE_REF_RE.test(trimmed)
  ) {
    throw new NativeSessionMethodError(
      'INVALID_PARAMS',
      'baseRef contains unsafe or invalid Git ref characters',
    );
  }
  return trimmed;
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

export async function detectWorkspaceBaseRefs(
  cwd: string,
  runGit: WorkspaceGitRunner,
): Promise<{ availableBaseRefs: string[]; defaultBaseRef?: string }> {
  const [refsRaw, headBranch] = await Promise.all([
    runGit(cwd, [
      'for-each-ref',
      '--format=%(refname:short)\t%(symref:short)',
      '--count=64',
      'refs/remotes/origin/HEAD',
      'refs/heads',
      'refs/remotes/origin',
      'refs/remotes/upstream',
    ]),
    runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch((error: unknown) => {
      // Detached HEAD or unborn branch exits with code 1.
      if ((error as { code?: unknown }).code === 1) return '';
      throw error;
    }),
  ]);
  const currentBranch = headBranch.trim();
  let originHeadTarget = '';
  const seen = new Set<string>();
  const allRefs: string[] = [];
  for (const line of refsRaw.split('\n')) {
    if (!line) continue;
    const [shortName, symref] = line.split('\t');
    if (shortName === 'origin/HEAD') {
      if (symref && symref !== 'origin/HEAD') originHeadTarget = symref;
      continue;
    }
    if (!shortName || shortName.endsWith('/HEAD') || seen.has(shortName)) continue;
    seen.add(shortName);
    allRefs.push(shortName);
  }
  const priorityOrder = [
    ...(originHeadTarget ? [originHeadTarget] : []),
    ...PRIORITY_BASE_REFS,
  ].filter((candidate, index, list) => seen.has(candidate) && list.indexOf(candidate) === index);
  const rest = allRefs.filter((ref) => !priorityOrder.includes(ref));
  const availableBaseRefs = [...priorityOrder, ...rest].slice(0, MAX_AVAILABLE_BASE_REFS);
  const defaultBaseRef =
    priorityOrder.find((ref) => ref !== currentBranch) ??
    priorityOrder[0] ??
    availableBaseRefs.find((ref) => ref !== currentBranch) ??
    availableBaseRefs[0];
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

export async function collectBranchWorkspaceChanges(
  cwd: string,
  repository: string,
  relative: string,
  mergeBase: string,
  runGit: WorkspaceGitRunner,
): Promise<{ files: NativeWorkspaceChangesResult['files']; truncated: boolean }> {
  const [trackedRaw, untrackedRaw] = await Promise.all([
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
  const files = sortedPaths
    .slice(0, WORKSPACE_CHANGE_LIMIT)
    .map((file) => ({ path: file, status: byPath.get(file)! }));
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
