import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

function normalizeRemoteIdentity(raw, cwd) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  if (/^(?:https?|ssh|git):\/\//u.test(trimmed) || /^[^@\s]+@[^:\s]+:/u.test(trimmed)) {
    return trimmed
      .replace(/^git@([^:]+):/u, 'https://$1/')
      .replace(/^ssh:\/\/git@/u, 'https://')
      .replace(/\.git$/u, '')
      .toLowerCase();
  }
  const resolved = path.resolve(cwd, trimmed);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Bounded O(1) checkout metadata for `cwd`: common git dir, toplevel, optional origin URL, and HEAD.
 * Works on shallow clones without walking commit history. Null outside Git.
 */
export function gitCheckoutIdentity(cwd) {
  const rev = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', 'HEAD'],
    { cwd, encoding: 'utf8' },
  );
  if (rev.status !== 0) return null;
  const [rawCommon, rawTop, rawHead] = rev.stdout.trim().split('\n');
  const sha = (rawHead || '').trim().toLowerCase();
  if (!rawCommon || !rawTop || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(sha)) return null;
  const toReal = (target) => {
    try {
      return realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  const commonDir = toReal(rawCommon);
  const toplevel = toReal(rawTop);
  const remote = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    cwd: toplevel,
    encoding: 'utf8',
  });
  const origin = remote.status === 0 ? normalizeRemoteIdentity(remote.stdout, toplevel) : null;
  return { commonDir, toplevel, origin, head: sha };
}

/**
 * Whether tracked files changed after a run that ended at `endedAtMs` on a clean or `dirty` tree:
 * edited since, or, for a dirty run, restored to HEAD. A tracked file deleted since is not seen.
 */
export function trackedChangesSince(cwd, dirty, endedAtMs) {
  const toplevel = gitCheckoutIdentity(cwd)?.toplevel;
  if (!toplevel) throw new Error(`Not a readable Git checkout: ${cwd}`);
  const status = spawnSync(
    'git',
    ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no'],
    { cwd: toplevel, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
  );
  if (status.status !== 0) throw new Error(`git status failed in ${cwd}: ${status.stderr}`);
  const changed = status.stdout.split('\0').filter(Boolean);
  if (!dirty || changed.length === 0) return dirty !== changed.length > 0;
  return changed.some((entry) => {
    const file = lstatSync(path.join(toplevel, entry.slice(3)), { throwIfNoEntry: false });
    return file !== undefined && file.mtimeMs > endedAtMs;
  });
}

/** Any clone or worktree of one repository, by common git dir or origin. */
export function sameRepository(left, right) {
  if (left.commonDir === right.commonDir) return true;
  if (left.origin && right.origin && left.origin === right.origin) return true;
  if (left.origin && (left.origin === right.toplevel || left.origin === right.commonDir))
    return true;
  if (right.origin && (right.origin === left.toplevel || right.origin === left.commonDir))
    return true;
  return false;
}
