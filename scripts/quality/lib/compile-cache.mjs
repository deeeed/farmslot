import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

/**
 * NODE_COMPILE_CACHE for a local run that did not choose one: the checkout's
 * `.cache/node-compile`, the directory CI uses. Node then reuses compiled module
 * code across processes and runs instead of compiling every dependency again.
 */
export function compileCacheEnv(env = process.env, repoRoot = REPO_ROOT) {
  return env.NODE_COMPILE_CACHE
    ? {}
    : { NODE_COMPILE_CACHE: join(repoRoot, '.cache', 'node-compile') };
}
