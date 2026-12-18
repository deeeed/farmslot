import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isRecord, type NodeBuildProvenance } from '@farmslot/protocol';

import { currentRuntimeBuild } from './native/runtime-build.js';

/** Written beside dist/.build-hash by scripts/build-dist-atomic.mjs and finish-dist-build.mjs. */
export const BUILD_META_FILE = '.build-meta.json';

const GIT_SHA = /^[0-9a-f]{40,64}$/;

function provenance(sha: unknown, at: unknown): NodeBuildProvenance {
  if (typeof sha !== 'string' || !GIT_SHA.test(sha)) return {};
  return { buildSha: sha, ...(typeof at === 'string' && at ? { builtAt: at } : {}) };
}

/**
 * The build of the package `moduleUrl` belongs to, read once by the caller at startup. A module
 * under dist/ reads that dist's .build-meta.json (absent in a build made outside a git checkout);
 * a module run from source under tsx asks git once for the checkout HEAD and its commit time.
 */
export function readBuildProvenance(moduleUrl: string): NodeBuildProvenance {
  const file = fileURLToPath(moduleUrl);
  const parts = file.split(sep);
  const dist = parts.lastIndexOf('dist');
  if (dist > 0) {
    let meta: unknown;
    try {
      meta = JSON.parse(
        readFileSync(join(parts.slice(0, dist + 1).join(sep), BUILD_META_FILE), 'utf8'),
      );
    } catch {
      // A build from an npm install or a pre-provenance deploy has no meta: its SHA is unknown.
      return {};
    }
    return isRecord(meta) ? provenance(meta.gitSha, meta.builtAt) : {};
  }
  const git = spawnSync('git', ['-C', dirname(file), 'show', '-s', '--format=%H%n%cI', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (git.status !== 0) return {};
  const [sha, at] = git.stdout.trim().split('\n');
  return provenance(sha, at);
}

/** This process's build plus the runtime build its native hosts record. */
export function runningBuild(moduleUrl: string): NodeBuildProvenance {
  return { ...readBuildProvenance(moduleUrl), runtimeBuild: currentRuntimeBuild() };
}
