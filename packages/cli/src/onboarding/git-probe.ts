// git-probe.ts: read-only git probes for slot clones (no writes, never throws).
import { spawnSync } from 'node:child_process';

/** Origin remote URL of a clone, or '' when git fails / no origin is configured. */
export function gitOriginUrl(repoDir: string): string {
  const result = spawnSync('git', ['-C', repoDir, 'remote', 'get-url', 'origin'], {
    encoding: 'utf-8',
  });
  if (result.error || result.status !== 0) return '';
  return result.stdout.trim();
}

/** True when `dir` is a shallow clone. Git cannot borrow objects from one through `--reference`. */
export function isShallowRepo(dir: string): boolean {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--is-shallow-repository'], {
    encoding: 'utf-8',
  });
  return result.status === 0 && result.stdout.trim() === 'true';
}
