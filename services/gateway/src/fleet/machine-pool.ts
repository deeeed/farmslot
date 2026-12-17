import path from 'node:path';

import type { MachineDispatchPolicy, PoolConfig } from '@farmslot/protocol';
import type { PoolFileEntry } from '@farmslot/protocol/node/slot-by-repo';
import { machinePoolFileName, resolveMachinePool } from '@farmslot/slot-config';

// Retain loader provenance without exposing file paths in the public pool DTO.
const sourceFiles = new WeakMap<PoolConfig, string>();

export function rememberPoolFile(pool: PoolConfig, file: string): void {
  sourceFiles.set(pool, file);
}

export function poolFileName(pool: PoolConfig): string | undefined {
  return sourceFiles.get(pool);
}

export function poolConfigId(pool: PoolConfig): string {
  return sourceFiles.get(pool) ?? `${pool.machine}/${pool.project}`;
}

export function resolveMachinePoolConfig(
  pools: readonly PoolConfig[],
  machine: string,
): PoolConfig | null {
  const entries = pools
    .filter((pool) => pool.machine === machine)
    .map((pool) => ({ file: sourceFiles.get(pool) ?? '', pool }));
  return resolveMachinePool(entries, machine) ?? null;
}

export function resolveMachinePoolConfigs(pools: readonly PoolConfig[]): Map<string, PoolConfig> {
  const grouped = new Map<string, PoolFileEntry<PoolConfig>[]>();
  for (const pool of pools) {
    const entries = grouped.get(pool.machine) ?? [];
    entries.push({ file: sourceFiles.get(pool) ?? '', pool });
    grouped.set(pool.machine, entries);
  }
  const resolved = new Map<string, PoolConfig>();
  for (const [machine, entries] of grouped) {
    const pool = resolveMachinePool(entries, machine);
    if (pool) resolved.set(machine, pool);
  }
  return resolved;
}

/**
 * Each machine's dispatch policy, by the rule of `resolveMachinePool`. A machine whose pool
 * settings are ambiguous gets none here: the fleet read must not fail over it, and every
 * machine-settings reader already refuses that machine with the ambiguity error.
 */
export function machineDispatchPolicies(
  pools: readonly PoolConfig[],
): Map<string, MachineDispatchPolicy> {
  const byMachine = new Map<string, PoolConfig[]>();
  for (const pool of pools)
    byMachine.set(pool.machine, [...(byMachine.get(pool.machine) ?? []), pool]);
  const policies = new Map<string, MachineDispatchPolicy>();
  for (const [machine, entries] of byMachine) {
    const canonical = entries.filter(
      (pool) => path.basename(sourceFiles.get(pool) ?? '') === machinePoolFileName(machine),
    );
    const pool =
      canonical.length === 1
        ? canonical[0]
        : canonical.length === 0 && entries.length === 1
          ? entries[0]
          : undefined;
    if (pool?.dispatch) policies.set(machine, pool.dispatch);
  }
  return policies;
}
