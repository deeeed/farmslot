import { execFile as execFileCallback, spawn } from 'node:child_process';
import { opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { NativeWorkspaceChangesResult, NativeWorkspaceListResult } from '@farmslot/protocol';

import { gitDiffArgs } from '../../scripts/git-diff.cjs';

import { readWorkspaceText, WORKSPACE_TEXT_LIMIT, workspacePath } from './workspace-files.js';
import {
  collectBranchWorkspaceChanges,
  collectDiffNumstat,
  detectWorkspaceBaseRefs,
  isUntrackedWorkspacePath,
  type NativeWorkspaceDiffOptions,
  resolveBranchMergeBase,
  STATUS_OUTPUT_LIMIT,
  WORKSPACE_CHANGE_LIMIT,
} from './workspace-scope.js';

export type { NativeWorkspaceDiffOptions } from './workspace-scope.js';

const execFile = promisify(execFileCallback);
const DIFF_TOO_LARGE = 'Diff exceeds the 1 MiB viewer limit.';

/**
 * The environment for a Git call. Inherited Git variables are dropped, so explicit directory
 * arguments cannot be redirected by Git plumbing variables; `env` adds the call's own, such as a
 * temporary index.
 */
export function gitEnvironment(
  env: Record<string, string> = {},
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    ...env,
  };
}

/** `input`, when given, is written to Git's stdin. A `timeout` of 0 never stops Git. */
export async function git(
  cwd: string,
  args: string[],
  maxBuffer = WORKSPACE_TEXT_LIMIT,
  env: Record<string, string> = {},
  input?: string,
  timeout = 15_000,
): Promise<string> {
  try {
    const running = execFile(
      'git',
      [
        '--literal-pathspecs',
        '--no-optional-locks',
        '-c',
        'core.quotePath=false',
        '-c',
        'core.fsmonitor=false',
        ...(args[0] === 'diff' ? gitDiffArgs(args.slice(1)) : args),
      ],
      { cwd, maxBuffer, timeout, env: gitEnvironment(env) },
    );
    if (input !== undefined) running.child.stdin?.end(input);
    const { stdout } = await running;
    return stdout;
  } catch (error) {
    // Output limits are expected for large workspaces; preserve other Git errors.
    if ((error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new Error(
        args[0] === 'status'
          ? 'Changes list exceeds the 8 MiB limit. Use Files to inspect individual paths.'
          : args[0] === 'diff'
            ? DIFF_TOO_LARGE
            : `Git ${args[0]} output exceeds the ${maxBuffer / 1024 / 1024} MiB limit.`,
        { cause: error },
      );
    throw error;
  }
}

function checkGitIgnored(cwd: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    const proc = spawn(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.quotePath=false',
        '-c',
        'core.fsmonitor=false',
        'check-ignore',
        '--stdin',
        '-z',
      ],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000, env: gitEnvironment() },
    );
    const chunks: Buffer[] = [];
    let inputFailed = false;
    // Git exits immediately outside a repository before reading stdin.
    proc.stdin.on('error', () => {
      inputFailed = true;
    });
    proc.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    proc.on('close', (code) => {
      if (inputFailed || (code !== 0 && code !== 1)) {
        resolve(new Set());
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf8');
      resolve(new Set(stdout.split('\0').filter(Boolean)));
    });
    proc.on('error', () => {
      resolve(new Set());
    });
    proc.stdin.end(`${paths.join('\0')}\0`);
  });
}

export async function nativeWorkspaceList(
  cwd: string,
  relative: string,
): Promise<NativeWorkspaceListResult> {
  const directory = await opendir(await workspacePath(cwd, relative));
  const entries: NativeWorkspaceListResult['entries'] = [];
  let truncated = false;
  for await (const entry of directory) {
    if (entry.name.toLowerCase() === '.git' || (!entry.isFile() && !entry.isDirectory())) continue;
    if (entries.length === 500) {
      truncated = true;
      break;
    }
    entries.push({
      path: [relative === '.' ? '' : relative, entry.name].filter(Boolean).join('/'),
      name: entry.name,
      directory: entry.isDirectory(),
    });
  }
  const ignored = await checkGitIgnored(
    cwd,
    entries.map((entry) => entry.path),
  );
  for (const entry of entries) {
    if (ignored.has(entry.path)) entry.ignored = true;
  }
  entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  return { entries, truncated };
}

async function findGitRepositoryRoot(cwd: string): Promise<string | undefined> {
  return git(cwd, ['rev-parse', '--show-toplevel'], WORKSPACE_TEXT_LIMIT, { LC_ALL: 'C' })
    .then((root) => root.replace(/\n$/, ''))
    .catch((error: unknown) => {
      const failure = error as { code?: unknown; stderr?: unknown };
      // Only Git's explicit absence is empty. Permission/corruption/exec failures stay errors.
      if (
        failure.code === 128 &&
        typeof failure.stderr === 'string' &&
        failure.stderr.startsWith('fatal: not a git repository (or any ')
      )
        return undefined;
      throw error;
    });
}

async function renderUntrackedSyntheticDiff(cwd: string, relative: string): Promise<string> {
  const text = await readWorkspaceText(cwd, relative);
  if (!text) return '';
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const name = JSON.stringify(`b/${relative}`);
  const diff = `diff --git ${JSON.stringify(`a/${relative}`)} ${name}\nnew file mode 100644\n--- /dev/null\n+++ ${name}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join('')}${text.endsWith('\n') ? '' : '\\ No newline at end of file\n'}`;
  if (Buffer.byteLength(diff) > WORKSPACE_TEXT_LIMIT) throw new Error(DIFF_TOO_LARGE);
  return diff;
}

async function attachWorkingTreeNumstat(
  cwd: string,
  repository: string,
  relative: string,
  files: NativeWorkspaceChangesResult['files'],
): Promise<void> {
  const headOrEmpty = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(
    async (error: unknown) => {
      if ((error as { code?: unknown }).code !== 1) throw error;
      return git(cwd, ['hash-object', '-t', 'tree', '/dev/null']);
    },
  );
  const numstat = await collectDiffNumstat(
    cwd,
    repository,
    relative,
    headOrEmpty.trim(),
    git,
    true,
  );
  for (const entry of files) {
    const stat = numstat.get(entry.path);
    if (stat) {
      entry.additions = stat.additions;
      entry.deletions = stat.deletions;
    }
  }
}

export async function nativeWorkspaceChanges(
  cwd: string,
  relative = '.',
  options: NativeWorkspaceDiffOptions = {},
): Promise<NativeWorkspaceChangesResult> {
  cwd = await realpath(cwd);
  if (relative !== '.') await workspacePath(cwd, relative, true);
  const repository = await findGitRepositoryRoot(cwd);
  if (repository === undefined) return { files: [], repository: false };
  const scope = options.scope ?? 'working-tree';
  const detected =
    relative === '.' || scope === 'branch'
      ? await detectWorkspaceBaseRefs(cwd, git, scope === 'branch')
      : undefined;
  const availableBaseRefs = detected?.availableBaseRefs ?? [];
  if (scope === 'branch') {
    const resolvedBaseRef =
      options.baseRef !== undefined ? options.baseRef : detected?.defaultBaseRef;
    if (resolvedBaseRef === undefined) {
      return { files: [], truncated: false, scope: 'branch', availableBaseRefs };
    }
    const mergeBase = await resolveBranchMergeBase(cwd, resolvedBaseRef, git);
    if (!mergeBase) {
      return {
        files: [],
        truncated: false,
        scope: 'branch',
        baseRef: resolvedBaseRef,
        availableBaseRefs,
      };
    }
    const branchChanges = await collectBranchWorkspaceChanges(
      cwd,
      repository,
      relative,
      mergeBase,
      git,
    );
    return {
      ...branchChanges,
      scope: 'branch',
      baseRef: resolvedBaseRef,
      availableBaseRefs,
    };
  }
  const raw = await git(
    cwd,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', relative],
    STATUS_OUTPUT_LIMIT,
  );
  const records = raw.split('\0');
  const files: NativeWorkspaceChangesResult['files'] = [];
  let truncated = false;
  let hasTrackedChange = false;
  for (let i = 0; i < records.length; i++) {
    if (!records[i]) continue;
    if (files.length === WORKSPACE_CHANGE_LIMIT) {
      truncated = true;
      break;
    }
    const status = records[i].slice(0, 2);
    const file = path.relative(cwd, path.join(repository, records[i].slice(3)));
    if (file === '..' || file.startsWith('../') || path.isAbsolute(file))
      throw new Error('Git returned a path outside the session workspace');
    if (status.includes('R') || status.includes('C')) i++;
    if (status !== '??') hasTrackedChange = true;
    files.push({ path: file, status });
  }
  if (relative === '.' && hasTrackedChange) {
    await attachWorkingTreeNumstat(cwd, repository, relative, files);
  }
  return {
    files,
    truncated,
    ...(relative === '.'
      ? {
          scope: 'working-tree' as const,
          ...(availableBaseRefs.length > 0 ? { availableBaseRefs } : {}),
        }
      : {}),
  };
}

export async function nativeWorkspaceDiff(
  cwd: string,
  relative: string,
  options: NativeWorkspaceDiffOptions = {},
): Promise<string> {
  await workspacePath(cwd, relative, true);
  if (options.scope === 'branch') {
    cwd = await realpath(cwd);
    const repository = await findGitRepositoryRoot(cwd);
    if (repository === undefined) return '';
    const baseRef =
      options.baseRef !== undefined
        ? options.baseRef
        : (await detectWorkspaceBaseRefs(cwd, git)).defaultBaseRef;
    if (baseRef === undefined) return '';
    const mergeBase = await resolveBranchMergeBase(cwd, baseRef, git);
    if (!mergeBase) return '';
    if (await isUntrackedWorkspacePath(cwd, relative, git)) {
      return renderUntrackedSyntheticDiff(cwd, relative);
    }
    return git(cwd, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--relative',
      mergeBase,
      '--',
      relative,
    ]);
  }
  const changes = await nativeWorkspaceChanges(cwd, relative);
  const file = changes.files.find((candidate) => candidate.path === relative);
  if (!file) return '';
  if (file.status === '??') return renderUntrackedSyntheticDiff(cwd, relative);
  // HEAD shows both staged and unstaged workspace changes. On an unborn branch,
  // staged additions have no HEAD, so use the empty tree produced by Git itself.
  const head = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(
    async (error: unknown) => {
      if ((error as { code?: unknown }).code !== 1) throw error;
      return git(cwd, ['hash-object', '-t', 'tree', '/dev/null']);
    },
  );
  return git(cwd, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--relative',
    head.trim(),
    '--',
    relative,
  ]);
}
