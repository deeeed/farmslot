import {
  HARDENED_GIT_ARGS,
  ISOLATED_GIT_ENV,
  parseNeutralizingConfigArgs,
} from '@farmslot/agent-runtime';

import { execFileArgv } from '../core/exec.js';

const GIT_TIMEOUT_MS = 30_000;
const HYDRATE_TIMEOUT_MS = 120_000;
/** Each of these outranks both the repository's configuration and the gateway's own environment. */
const HYDRATE_ENV: Record<string, string> = {
  ...ISOLATED_GIT_ENV,
  // No `ext::` or other remote helper, whatever `protocol.*.allow` says.
  GIT_ALLOW_PROTOCOL: 'https:ssh:file',
  // The hardened arguments disable SSH, which the promisor remote usually needs. Never a prompt.
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  SSH_ASKPASS_REQUIRE: 'never',
};

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitCommandError';
  }
}

export async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string }> {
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

export async function runGitRaw(args: readonly string[]): Promise<{ stdout: string }> {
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

export async function runGitStatusPorcelain(
  cwd: string,
  format: readonly string[] = ['--porcelain=v1'],
): Promise<string> {
  const neutralArgs = await neutralizeRepoGitArgs(cwd);
  const result = await execFileArgv(
    [
      'git',
      ...HARDENED_GIT_ARGS,
      ...neutralArgs,
      '-C',
      cwd,
      'status',
      ...format,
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

/** Objects `sha` needs that the repository does not hold. Never fetches them. */
async function missingCommitObjects(cwd: string, sha: string): Promise<string[]> {
  const { stdout } = await runGit(cwd, [
    'rev-list',
    '--objects',
    '--missing=print',
    '--no-walk',
    sha,
  ]);
  return stdout.split('\n').filter((line) => line.startsWith('?'));
}

/** `remote.<name>.uploadpack` names a command Git runs, and Git ignores a later `-c` for it. */
async function assertNoUploadPackCommand(cwd: string): Promise<void> {
  try {
    await runGit(cwd, ['config', '--includes', '--get-regexp', '^remote\\..*\\.uploadpack$']);
  } catch (error) {
    // Exit 1 is Git's "no such key".
    if (error instanceof GitCommandError && error.exitCode === 1) return;
    throw error;
  }
  throw new Error(
    `The Skills repository ${cwd} is missing objects, and its configuration sets remote.<name>.uploadpack, a command that is never run to fetch them. Remove that setting, then retry.`,
  );
}

/**
 * Fetch a partial clone's missing objects for `sha` by reading its whole tree. `git archive` adds
 * objects only: HEAD, refs, index and working tree stay as they are.
 */
async function hydrateCommitObjects(cwd: string, sha: string): Promise<void> {
  const args = ['archive', '--format=tar', '--output=/dev/null', sha];
  const result = await execFileArgv(
    [
      'git',
      ...HARDENED_GIT_ARGS,
      ...(await neutralizeRepoGitArgs(cwd)),
      // The fetch must not start a repack under the clone that follows.
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      '-C',
      cwd,
      ...args,
    ],
    {
      timeout: HYDRATE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: HYDRATE_ENV,
    },
  );
  if (result.exitCode !== 0) {
    throw new GitCommandError(
      `git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
      result.exitCode,
      result.stderr,
    );
  }
}

/**
 * A `blob:none` partial clone may hold a commit without its blobs, and a local clone of it checks
 * out without them and still exits 0. Fetch what is missing, or refuse before anything is cloned.
 */
export async function ensureCommitObjectsPresent(cwd: string, sha: string): Promise<void> {
  if ((await missingCommitObjects(cwd, sha)).length === 0) return;
  await assertNoUploadPackCommand(cwd);
  let cause: unknown;
  try {
    await hydrateCommitObjects(cwd, sha);
  } catch (error) {
    // The check below decides; the failure is reported as its cause.
    cause = error;
  }
  const missing = await missingCommitObjects(cwd, sha);
  if (missing.length === 0) return;
  throw new Error(
    `Skills commit ${sha} is missing ${missing.length} Git object(s) in ${cwd}, a partial clone, and they could not be fetched${
      cause instanceof Error ? ` (${cause.message})` : ''
    }. Give the gateway host non-interactive HTTPS or SSH access to its remote, or use a full clone, then retry.`,
    { cause },
  );
}
