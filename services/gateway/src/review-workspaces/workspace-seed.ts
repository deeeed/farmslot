import os from 'node:os';
import path from 'node:path';

import type { PoolConfig } from '@farmslot/protocol';
import { resolveRemoteRepo } from '@farmslot/slot-config';

import { isLocal } from '../core/locality.js';

const MAX_SEED_REPOSITORIES = 16;

function normalizeCandidateRepoPath(rawRepo: unknown, pool: PoolConfig): string | undefined {
  if (typeof rawRepo !== 'string') return undefined;
  const trimmed = rawRepo.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  let expanded = trimmed;
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    if (pool.sshUser) {
      expanded = resolveRemoteRepo(trimmed, pool.os || 'linux', pool.sshUser);
    } else if (isLocal(pool.host, pool.machine)) {
      expanded = path.join(os.homedir(), trimmed.slice(2));
    } else {
      return undefined;
    }
  }
  if (!path.posix.isAbsolute(expanded)) return undefined;
  const normalized = path.posix.normalize(expanded).replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : undefined;
}

/** Extract deduplicated, strictly-absolute candidate checkout paths for one machine and project. */
export function selectSeedRepositoriesFromPools(
  pools: readonly PoolConfig[],
  machine: string,
  project: string,
): string[] {
  const enabled: string[] = [];
  const disabled: string[] = [];
  const seen = new Set<string>();
  const add = (target: string[], value: string | undefined) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    target.push(value);
  };
  for (const pool of pools) {
    if (pool.machine !== machine) continue;
    for (const slot of pool.slots ?? []) {
      if ((slot.project || pool.project) !== project) continue;
      const candidate = normalizeCandidateRepoPath(slot.repo, pool);
      add(slot.enabled === false ? disabled : enabled, candidate);
    }
  }
  return [...enabled, ...disabled].slice(0, MAX_SEED_REPOSITORIES);
}

/** Best-effort discovery of local slot checkout paths on `machine` for `project`. */
export async function collectReviewWorkspaceSeedRepositories(
  machine: string,
  project: string,
  knownPool?: PoolConfig,
  loadPools?: () => Promise<PoolConfig[]>,
): Promise<string[]> {
  const pools: PoolConfig[] = [];
  if (knownPool) pools.push(knownPool);
  try {
    const loader = loadPools ?? (await import('../fleet/state.js')).loadPoolConfigs;
    pools.push(...(await loader()));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[review-workspaces] seed pool lookup skipped for ${machine}/${project}: ${message}`,
    );
  }
  return selectSeedRepositoriesFromPools(pools, machine, project);
}

/** Build the optional `seedRepositories` payload field for workspace allocation. */
export async function resolveAllocateSeedPayload(
  action: string,
  machine: string,
  project: string,
  knownPool?: PoolConfig,
): Promise<{ seedRepositories?: string[] }> {
  if (action !== 'allocate') return {};
  const seedRepositories = await collectReviewWorkspaceSeedRepositories(
    machine,
    project,
    knownPool,
  );
  return seedRepositories.length > 0 ? { seedRepositories } : {};
}
