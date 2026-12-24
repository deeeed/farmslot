import os from 'node:os';

import { type PoolConfig, reviewWorkspaceMachinePools } from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { poolConfigId } from '../fleet/machine-pool.js';
import { getMachineHealth } from '../fleet/node-health.js';
import { assertMachineTakesFarmWork } from '../fleet/registered-machines.js';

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

/**
 * The pool and effective capacity a review on this machine belongs to. Reads of existing reviews
 * resolve a disabled (`max_concurrent: 0`) pool too; only new admission refuses it.
 */
export function resolveReviewWorkspacePool(
  pools: readonly PoolConfig[],
  machine: string,
  project: string,
): ReviewEnabledPool {
  const matches = reviewWorkspaceMachinePools(pools, machine, project);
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
  if (hasReviewWorkspaces(pool)) return pool;
  return {
    ...pool,
    reviewWorkspaces: { maxConcurrent: defaultReviewWorkspaceCapacity(hostMemoryGb(pool)) },
  };
}

/** The pool new review work is admitted to: an explicit `max_concurrent: 0` refuses it. */
export function admittedReviewWorkspacePool(
  pools: readonly PoolConfig[],
  machine: string,
  project: string,
): ReviewEnabledPool {
  assertMachineTakesFarmWork(machine);
  const pool = resolveReviewWorkspacePool(pools, machine, project);
  if (pool.reviewWorkspaces.maxConcurrent === 0)
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `Review workspace capacity is disabled on ${machine} for project ${project}`,
    );
  return pool;
}
