// onboarding/pack-git.ts: fetch a pack's exact commits into a staging directory, then install those
// commits into the workspace clone without asking the remote again.
import { spawnSync } from 'node:child_process';
import { constants, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { PackSubmodule, ProjectPlanCommit } from '@farmslot/protocol';

import { type CloneStdio, packCloneTarget, runGitClone } from './clone-progress.js';
import { gitOriginUrl } from './git-probe.js';
import { AddError, PackOperationError } from './pack-error.js';
import {
  assertPackRef,
  FULL_SHA,
  packSourceUrl,
  withoutCredentialsIn,
  withoutUrlCredentials,
} from './pack-source.js';
import { sameRepoUrl } from './parallel-clone.js';

const MAX_SUBMODULES = 20;
const MAX_BUFFER = 64 * 1024 * 1024;

/** Git for untrusted packs: no repository hooks, and only the transports a pack URL may use. */
export function packGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  return {
    ...env,
    GIT_ALLOW_PROTOCOL: env.GIT_ALLOW_PROTOCOL ?? 'https:ssh',
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'core.hooksPath',
    [`GIT_CONFIG_VALUE_${count}`]: '/dev/null',
  };
}

/** Commands on local paths only; `file` is how Git names one repository to another. */
const localGitEnv = (): NodeJS.ProcessEnv => ({ ...packGitEnv(), GIT_ALLOW_PROTOCOL: 'file' });

function tryGit(dir: string, args: string[], env = packGitEnv()) {
  const result = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf-8',
    env,
    maxBuffer: MAX_BUFFER,
  });
  if (result.error) throw new AddError(`git failed to start: ${result.error.message}`);
  return result;
}

function git(dir: string, args: string[], env = packGitEnv()): string {
  const result = tryGit(dir, args, env);
  if (result.status !== 0)
    throw new AddError(
      `git ${args.join(' ')} failed in ${dir}: ${withoutCredentialsIn(result.stderr.trim())}`,
    );
  return result.stdout.trim();
}

/** Commands that reach the remote show Git's own progress and prompts, as `project add` always did. */
function remoteGit(dir: string, args: string[], stdio: CloneStdio, failure: () => Error): void {
  const result = spawnSync('git', ['-C', dir, ...args], { stdio, env: packGitEnv() });
  if (result.error) throw new AddError(`git failed to start: ${result.error.message}`);
  if (result.status !== 0) throw failure();
}

export const REMOTE_TIMEOUT_MS = 10_000;

/** Environment for a remote question nobody is there to answer a prompt for. */
export function unattendedGitEnv(): NodeJS.ProcessEnv {
  const env = packGitEnv();
  return {
    ...env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=10',
  };
}

/** Git reports every remote failure as exit 128, so its untranslated message is the only signal. */
export function classifyRemoteFailure(stderr: string): 'auth' | 'offline' {
  return /could not resolve host|could not connect|failed to connect|couldn't connect|connection (?:refused|timed out|reset)|operation timed out|network is unreachable/i.test(
    stderr,
  )
    ? 'offline'
    : 'auth';
}

/** Ask the remote again with output captured: the failed command wrote to the operator's terminal. */
function unreadable(source: string): PackOperationError {
  const probe = spawnSync('git', ['ls-remote', '--', source, 'HEAD'], {
    encoding: 'utf-8',
    env: unattendedGitEnv(),
    timeout: REMOTE_TIMEOUT_MS,
  });
  if (probe.error || classifyRemoteFailure(probe.stderr) === 'offline')
    return new PackOperationError(
      'SOURCE_OFFLINE',
      `cannot reach the pack repository ${source}; retry when it is online`,
    );
  return new PackOperationError(
    'SOURCE_AUTH',
    `cannot read the pack repository; test it on this machine with: git ls-remote ${source}`,
  );
}

export interface PackCommits {
  sha: string;
  submodules: PackSubmodule[];
  /** The ref was a tag, which should not move. */
  tag?: boolean;
}

/** The branch a clone's origin/HEAD names, or undefined when the remote does not say. */
function defaultBranch(dir: string): string | undefined {
  const head = tryGit(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  return head.status === 0 ? head.stdout.trim().replace(/^origin\//, '') : undefined;
}

/** Resolve `ref` once; nothing after this looks at a branch or tag again. */
function resolveCommit(
  dir: string,
  ref: string | undefined,
  stdio: CloneStdio,
): { sha: string; branch?: string; tag?: boolean } {
  const commit = (name: string) => {
    const result = tryGit(dir, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  if (ref === undefined) {
    const sha = commit('refs/remotes/origin/HEAD');
    if (!sha) throw new PackOperationError('REF_MISSING', 'the pack remote has no default branch');
    return { sha, branch: defaultBranch(dir) };
  }
  assertPackRef(ref);
  const branch = commit(`refs/remotes/origin/${ref}`);
  if (branch) return { sha: branch, branch: ref };
  const tag = commit(`refs/tags/${ref}`);
  if (tag) return { sha: tag, tag: true };
  if (FULL_SHA.test(ref)) {
    // A commit no branch or tag reaches is absent from the clone until it is asked for by id.
    if (!commit(ref))
      remoteGit(
        dir,
        ['fetch', '--quiet', 'origin', ref],
        stdio,
        () => new PackOperationError('REF_MISSING', `the pack remote has no commit ${ref}`),
      );
    const sha = commit(ref);
    if (sha) return { sha };
  }
  throw new PackOperationError(
    'REF_MISSING',
    `the pack remote has no branch, tag or full commit id '${ref}'`,
  );
}

interface SubmoduleEntry {
  name: string;
  path: string;
}

function declaredSubmodules(dir: string): SubmoduleEntry[] {
  if (!existsSync(join(dir, '.gitmodules'))) return [];
  const listed = tryGit(dir, [
    'config',
    '-z',
    '-f',
    '.gitmodules',
    '--get-regexp',
    '^submodule\\..*\\.path$',
  ]);
  return listed.stdout
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const split = record.indexOf('\n');
      return {
        name: record.slice('submodule.'.length, split - '.path'.length),
        path: record.slice(split + 1),
      };
    });
}

/** Check out every submodule at the tip of the branch it follows, and record what that was. */
function stageSubmodules(
  dir: string,
  packBranch: string | undefined,
  stdio: CloneStdio,
): PackSubmodule[] {
  const entries = declaredSubmodules(dir);
  if (entries.length === 0) return [];
  if (entries.length > MAX_SUBMODULES)
    throw new PackOperationError(
      'PACK_INVALID',
      `the pack has ${entries.length} submodules; the limit is ${MAX_SUBMODULES}`,
    );
  git(dir, ['submodule', 'init', '--quiet']);
  git(dir, ['submodule', 'sync', '--quiet']);
  const urls = entries.map(({ name }) =>
    packSourceUrl(git(dir, ['config', '--get', `submodule.${name}.url`])),
  );
  remoteGit(
    dir,
    ['submodule', 'update', '--init', '--remote', '--force', '--quiet', '--jobs', '4'],
    stdio,
    () =>
      new PackOperationError(
        'SOURCE_AUTH',
        'submodule update failed; check that this machine can read every submodule (SSH keys)',
      ),
  );
  return entries.map(({ name, path }, index) => {
    if (existsSync(join(dir, path, '.gitmodules')))
      throw new PackOperationError(
        'PACK_INVALID',
        `submodule ${path} has submodules of its own; a pack may nest one level`,
      );
    const declared = tryGit(dir, [
      'config',
      '-f',
      '.gitmodules',
      '--get',
      `submodule.${name}.branch`,
    ]);
    const branch = declared.status === 0 ? declared.stdout.trim() : undefined;
    const ref = branch === '.' ? packBranch : branch;
    return {
      path,
      url: urls[index],
      ...(ref ? { ref } : {}),
      sha: git(join(dir, path), ['rev-parse', 'HEAD']),
    };
  });
}

/**
 * Fetch `source` at `ref` into the empty path `dir`. An existing workspace clone (`seed`) lends its
 * objects, so an unchanged pack costs one fetch; the clone itself is only read.
 */
export function stagePackRepository(
  source: string,
  ref: string | undefined,
  dir: string,
  seed: string,
  stdio: CloneStdio,
  info?: (message: string) => void,
): PackCommits {
  if (existsSync(join(seed, '.git'))) {
    const origin = gitOriginUrl(seed);
    // Same-named packs from different remotes must not silently share a clone.
    if (!sameRepoUrl(withoutUrlCredentials(origin), source))
      throw new PackOperationError(
        'NAME_TAKEN',
        `pack clone ${seed} tracks ${withoutUrlCredentials(origin) || '(no origin remote)'}, not ${source} — remove it or rename one pack repo`,
      );
    mkdirSync(dir, { recursive: true });
    cpSync(join(seed, '.git'), join(dir, '.git'), {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      // A linked worktree would hold its branch here too; a lock belongs to a process on the seed.
      filter: (from) => from !== join(seed, '.git', 'worktrees') && !/\.lock$/.test(from),
    });
    git(dir, ['remote', 'set-url', 'origin', source]);
    remoteGit(dir, ['fetch', '--quiet', '--prune', '--tags', '--force', 'origin'], stdio, () =>
      unreadable(source),
    );
    // Follow the remote's current default branch, not the one cached at clone time.
    remoteGit(dir, ['remote', 'set-head', 'origin', '--auto'], quiet(stdio), () =>
      unreadable(source),
    );
  } else {
    mkdirSync(dirname(dir), { recursive: true });
    runGitClone(
      stdio,
      { ...packCloneTarget(source, dir), statusLine: `cloning pack into ${seed}` },
      dirname(dir),
      (cmd, args, opts) => {
        const result = spawnSync(cmd, args, { ...opts, env: packGitEnv() });
        if (result.error || result.status !== 0) throw unreadable(source);
      },
      info,
    );
  }
  const { sha, branch, tag } = resolveCommit(dir, ref, stdio);
  git(dir, ['checkout', '--quiet', '--force', ...(branch ? ['-B', branch] : ['--detach']), sha]);
  return { sha, submodules: stageSubmodules(dir, branch, stdio), ...(tag ? { tag } : {}) };
}

/** `set-head` prints a line on stdout even when nothing changed. */
const quiet = (stdio: CloneStdio): CloneStdio => (stdio === 'inherit' ? [0, 2, 2] : stdio);

export function movePath(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/** Move one existing clone to `sha`, whose objects `staged` has. Local edits go to `git stash`. */
function installRepository(
  staged: string,
  dest: string,
  sha: string,
  info: (message: string) => void,
): void {
  git(dest, ['fetch', '--quiet', '--no-tags', staged, 'HEAD'], localGitEnv());
  const lines = (args: string[]) => git(dest, args).split('\0').filter(Boolean);
  const shipped = new Set(lines(['ls-tree', '-r', '-z', '--name-only', sha]));
  const parents = (file: string) =>
    file.split('/').flatMap((_, i, parts) => (i ? [parts.slice(0, i).join('/')] : []));
  const shippedDirs = new Set([...shipped].flatMap(parents));
  // Untracked files stay, except where the new commit needs the path: for a file of the same name,
  // for a directory, or for a file in place of a directory above it.
  const inTheWay = (file: string) =>
    shipped.has(file) || shippedDirs.has(file) || parents(file).some((dir) => shipped.has(dir));
  const edited = [
    ...lines(['diff', '--name-only', '-z', '--ignore-submodules=all', 'HEAD']),
    ...lines(['ls-files', '--others', '-z'])
      .map((file) => file.replace(/\/$/, ''))
      .filter(inTheWay),
  ];
  if (edited.length > 0) {
    const stash = [
      'stash',
      'push',
      '--quiet',
      '--all',
      '-m',
      'farmslot pack update',
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    ];
    const result = spawnSync('git', ['-C', dest, ...stash], {
      input: edited.join('\0'),
      encoding: 'utf-8',
      env: { ...packGitEnv(), GIT_LITERAL_PATHSPECS: '1' },
    });
    if (result.status !== 0)
      throw new AddError(
        `cannot stash ${edited.length} local edit(s) in ${dest}: ${result.stderr.trim()}`,
      );
    info(
      `stashed ${edited.length} local edit(s) in pack clone ${dest} (recover: git -C ${dest} stash pop)`,
    );
  }
  git(dest, ['reset', '--hard', '--quiet', sha]);
}

/**
 * Put the staged commits in the workspace clone `dest`. It reads only the staging directory, so a
 * branch that moved since the plan has no effect. Untracked files in the clone stay.
 */
export function installPackRepository(
  staged: string,
  dest: string,
  commits: PackCommits,
  info: (message: string) => void,
): void {
  if (!existsSync(join(dest, '.git'))) {
    if (existsSync(dest) && readdirSync(dest).length > 0)
      throw new PackOperationError(
        'NAME_TAKEN',
        `${dest} exists and is not a pack clone; move it aside`,
      );
    rmSync(dest, { recursive: true, force: true });
    movePath(staged, dest);
    return;
  }
  installRepository(staged, dest, commits.sha, info);
  git(dest, ['remote', 'set-url', 'origin', gitOriginUrl(staged)]);
  const names = new Map(declaredSubmodules(dest).map((entry) => [entry.path, entry.name]));
  if (names.size > 0) {
    git(dest, ['submodule', 'init', '--quiet']);
    git(dest, ['submodule', 'sync', '--quiet']);
  }
  for (const { path, sha } of commits.submodules) {
    if (existsSync(join(dest, path, '.git'))) {
      installRepository(join(staged, path), join(dest, path), sha, info);
      continue;
    }
    const module = join('.git', 'modules', names.get(path) ?? path);
    // Both halves of a submodule hold relative paths, so they move together.
    for (const part of [module, path]) {
      rmSync(join(dest, part), { recursive: true, force: true });
      movePath(join(staged, part), join(dest, part));
    }
  }
}

/** Commit and submodules of a pack directory that is itself a clean Git checkout, else undefined. */
export function directoryCommits(dir: string): PackCommits | undefined {
  if (!existsSync(join(dir, '.git'))) return undefined;
  const head = tryGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.status !== 0 || git(dir, ['status', '--porcelain'])) return undefined;
  return {
    sha: head.stdout.trim(),
    submodules: declaredSubmodules(dir).flatMap(({ path }) => {
      const url = gitOriginUrl(join(dir, path));
      const sub = tryGit(join(dir, path), ['rev-parse', '--verify', '--quiet', 'HEAD']);
      // An uninitialised submodule answers with the parent repository's commit.
      return existsSync(join(dir, path, '.git')) && sub.status === 0
        ? [{ path, url: withoutUrlCredentials(url), sha: sub.stdout.trim() }]
        : [];
    }),
  };
}

/** How far one repository moves, from objects the staging directory already has. */
export function describeCommitMove(
  dir: string,
  path: string,
  url: string,
  from: string | undefined,
  to: string,
): ProjectPlanCommit {
  const move = { path, url, ...(from ? { from } : {}), to };
  if (!from || from === to) return move;
  const known = tryGit(dir, ['cat-file', '-e', `${from}^{commit}`]).status === 0;
  if (!known || tryGit(dir, ['merge-base', '--is-ancestor', from, to]).status !== 0)
    return { ...move, rewritten: true };
  return { ...move, commits: Number(git(dir, ['rev-list', '--count', `${from}..${to}`])) };
}
