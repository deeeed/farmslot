import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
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

/** Whether tracked files differ from HEAD, as the recipe runner records `sourceDirty`. */
export function hasTrackedChanges(cwd) {
  const status = spawnSync(
    'git',
    ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=none'],
    { cwd, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
  );
  if (status.status !== 0) throw new Error(`git status failed in ${cwd}: ${status.stderr}`);
  return status.stdout.length > 0;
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
