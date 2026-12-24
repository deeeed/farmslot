// The `pool/<machine>.json` of a member's machine. Every value in it is the gateway's own or was
// validated as a typed field: a pool file ends up in shell commands.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isRecord, type PoolRegistration } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { linkOnlyTarget, NODE_LINK_FLAG } from '@farmslot/protocol/node/slot-by-repo';

import { invalidateMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';

import type { EnrollmentRecord } from './records.js';

function poolPath(machine: string): string {
  return join(currentFarmPaths('gateway').pool, `${machine}.json`);
}

/** Whose file is in the way, or undefined when there is none. */
export function poolFileOwner(machine: string): string | undefined {
  let source: string;
  try {
    source = readFileSync(poolPath(machine), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  let pool: unknown;
  try {
    pool = JSON.parse(source);
  } catch (error) {
    // An operator's half-written file: it is not ours, so it is neither replaced nor deleted.
    if (error instanceof SyntaxError) return 'operator';
    throw error;
  }
  const registration = isRecord(pool) ? pool.registration : undefined;
  return isRecord(registration) && typeof registration.nodePrincipalId === 'string'
    ? registration.nodePrincipalId
    : 'operator';
}

export function writeRegisteredPool(record: EnrollmentRecord): void {
  const registration: PoolRegistration = {
    nodePrincipalId: record.nodePrincipalId,
    owner: { principalId: record.owner.principalId, generation: record.owner.generation },
    state: 'active',
    // Nobody else's work runs here before leases exist (slice 5).
    lease: { audience: 'owner', projects: [], work: [], maxConcurrentRuns: 0 },
  };
  const project = record.checkouts[0]?.project;
  const pool = {
    $schema: '../schemas/pool.schema.json',
    machine: record.machine,
    ...(project ? { project } : {}),
    platform: 'cli',
    os: record.os,
    ...linkOnlyTarget(record.machine),
    registration,
    review_workspaces: { max_concurrent: 0 },
    env: { [NODE_LINK_FLAG]: '1' },
    slots: record.checkouts.map((checkout, index) => ({
      id: record.slotIds[index],
      enabled: false,
      project: checkout.project,
      repo: checkout.path,
      session: record.slotIds[index],
    })),
  };
  const path = poolPath(record.machine);
  // The suffix keeps pool readers away from the partial file.
  writeFileSync(`${path}.tmp`, `${JSON.stringify(pool, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
  invalidateMachinePoolSnapshot(currentFarmPaths('gateway').pool);
}

/** Deletes the file only while it is this enrollment's own. */
export function removeRegisteredPool(record: EnrollmentRecord): void {
  if (poolFileOwner(record.machine) !== record.nodePrincipalId) return;
  rmSync(poolPath(record.machine));
  invalidateMachinePoolSnapshot(currentFarmPaths('gateway').pool);
}
