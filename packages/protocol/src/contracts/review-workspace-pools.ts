import type { PoolConfig } from './config.js';

type ReviewPool = Pick<PoolConfig, 'machine' | 'project' | 'slots' | 'reviewWorkspaces'>;

/** Picker text for a pool's static-review capacity: its explicit cap or the host default. */
export function reviewWorkspaceCapacityLabel(pool: Pick<PoolConfig, 'reviewWorkspaces'>): string {
  return pool.reviewWorkspaces
    ? `up to ${pool.reviewWorkspaces.maxConcurrent} reviews`
    : 'host default';
}

/**
 * The pools a machine reviews `project` from. A pool with explicit `review_workspaces` wins over
 * unconfigured pools, which use the host-memory default. Admission accepts exactly one result.
 */
export function reviewWorkspaceMachinePools<T extends ReviewPool>(
  pools: readonly T[],
  machine: string,
  project: string,
): T[] {
  const members = pools.filter(
    (pool) =>
      pool.machine === machine &&
      (pool.project === project || pool.slots.some((slot) => slot.project === project)),
  );
  const explicit = members.filter((pool) => pool.reviewWorkspaces);
  return explicit.length ? explicit : members;
}

/**
 * One pool per machine that admits new static reviews for `project` (any served project when
 * omitted), explicit capacity first. `max_concurrent: 0` and ambiguous machines are excluded.
 */
export function eligibleReviewWorkspacePools<T extends ReviewPool>(
  pools: readonly T[],
  project?: string,
): T[] {
  const eligible: T[] = [];
  for (const machine of new Set(pools.map((pool) => pool.machine))) {
    const projects = project
      ? [project]
      : pools
          .filter((pool) => pool.machine === machine)
          .flatMap((pool) => [pool.project, ...pool.slots.map((slot) => slot.project)]);
    const pool = [...new Set(projects)]
      .map((name) => reviewWorkspaceMachinePools(pools, machine, name))
      .find((matches) => matches.length === 1 && matches[0].reviewWorkspaces?.maxConcurrent !== 0);
    if (pool) eligible.push(pool[0]);
  }
  return eligible.sort(
    (left, right) => Number(!left.reviewWorkspaces) - Number(!right.reviewWorkspaces),
  );
}

/**
 * Machines a static review may be planned on: its target alone, so admission reports that
 * machine's own refusal, otherwise every eligible machine in preference order.
 */
export function reviewWorkspaceCandidateMachines(
  pools: readonly ReviewPool[],
  request: { project: string; reviewWorkspaceTarget?: { machine: string } },
): string[] {
  if (request.reviewWorkspaceTarget) return [request.reviewWorkspaceTarget.machine];
  return eligibleReviewWorkspacePools(pools, request.project).map((pool) => pool.machine);
}

/** A full review machine's typed refusal: callers queue the review instead of failing. */
export function isReviewCapacityRefusal(
  error: unknown,
): error is Error & { code: 'REVIEW_WORKSPACE_CAPACITY' } {
  return error instanceof Error && 'code' in error && error.code === 'REVIEW_WORKSPACE_CAPACITY';
}
