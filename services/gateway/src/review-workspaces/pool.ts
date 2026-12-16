import os from 'node:os';

import type { PoolConfig } from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { poolConfigId } from '../fleet/machine-pool.js';
import { getMachineHealth } from '../fleet/node-health.js';

type ReviewEnabledPool = PoolConfig & {
  reviewWorkspaces: NonNullable<PoolConfig['reviewWorkspaces']>;
};

function hasReviewWorkspaces(pool: PoolConfig): pool is ReviewEnabledPool {
  return Boolean(pool.reviewWorkspaces);
}

const GIB = 1024 ** 3;

/** Unknown memory keeps the conservative single review. */
export function defaultReviewWorkspaceCapacity(memoryTotalGb: number | undefined): number {
  return memoryTotalGb !== undefined && memoryTotalGb > 32 ? 2 : 1;
}

function hostMemoryGb(pool: PoolConfig): number | undefined {
  if (isLocal(pool.host, pool.machine)) return os.totalmem() / GIB;
  return getMachineHealth(pool.machine)?.system?.memoryTotalGb;
}

export function resolveReviewWorkspacePool(
  pools: readonly PoolConfig[],
  machine: string,
  project: string,
): ReviewEnabledPool {
  const members = pools.filter(
    (pool) =>
      pool.machine === machine &&
      (pool.project === project || pool.slots.some((slot) => slot.project === project)),
  );
  // Explicit capacity keeps its exact selection; otherwise the project pool gets a host default.
  const explicit = members.filter((pool) => pool.reviewWorkspaces);
  const matches = explicit.length ? explicit : members;
  if (matches.length === 0) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `Machine ${machine} has no pool with review workspace capacity configured for project ${project}`,
    );
  }
  if (matches.length !== 1) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `Review machine ${machine} must resolve to exactly one pool configuration for project ${project}; matching pools: ${matches.map(poolConfigId).join(', ')}`,
    );
  }
  const pool = matches[0];
  if (pool.reviewWorkspaces?.maxConcurrent === 0) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `Review workspace capacity is disabled on ${machine} for project ${project}`,
    );
  }
  if (hasReviewWorkspaces(pool)) return pool;
  return {
    ...pool,
    reviewWorkspaces: { maxConcurrent: defaultReviewWorkspaceCapacity(hostMemoryGb(pool)) },
  };
}

/** Review candidates: explicit capacity before host-default capacity; 0 disables a machine. */
export function reviewPoolsByPreference(pools: PoolConfig[]): PoolConfig[] {
  return pools
    .filter((pool) => pool.reviewWorkspaces?.maxConcurrent !== 0)
    .sort((left, right) => Number(!left.reviewWorkspaces) - Number(!right.reviewWorkspaces));
}
