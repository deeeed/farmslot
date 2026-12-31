// farm-packs.ts: the one owner of project imports, updates and pack checks in this gateway, and the
// admission they and the packs' own updaters hold.
import { invalidateProjectVarsCache, poolDirectory, readSlotPools } from '@farmslot/slot-config';

import { GatewayMethodError } from '../core/method-error.js';
import { activePrepareSlots } from '../core/native-worker-exclusion.js';
import { invalidateMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { publishConfigurationResources } from '../resources/configuration-changes.js';

import {
  assertPackAutoUpdateAdmissionOpen,
  isPackAutoUpdateMaintenanceActive,
} from './pack-auto-update.js';
import { PackUpdateChecks } from './pack-update-checks.js';
import { ProjectOperations, type ProjectOperationsOptions } from './project-operations.js';

export interface FarmPacksOptions {
  broadcast: NonNullable<ProjectOperationsOptions['broadcast']>;
  scheduleChecks: boolean;
  refreshFleet: () => Promise<unknown>;
  /** Admission opened again. */
  dispatchQueued: () => void;
}

let operations = new ProjectOperations();
let checks = new PackUpdateChecks(operations, publishConfigurationResources);

export function initFarmPacks(options: FarmPacksOptions): void {
  stopFarmPacks();
  operations = new ProjectOperations({
    broadcast: options.broadcast,
    blocked: () =>
      isPackAutoUpdateMaintenanceActive()
        ? "a pack's own updater is running; retry when it finishes"
        : undefined,
    onFarmChanged: () => {
      invalidateProjectVarsCache();
      invalidateMachinePoolSnapshot(poolDirectory());
      publishConfigurationResources();
      options
        .refreshFleet()
        .catch((error: unknown) => console.error('[farm-packs] fleet refresh failed:', error))
        .finally(options.dispatchQueued);
    },
  });
  operations.start();
  checks = new PackUpdateChecks(operations, publishConfigurationResources);
  if (options.scheduleChecks) checks.start();
}

export function stopFarmPacks(): void {
  checks.stop();
  operations.stop();
}

export const projectOperations = (): ProjectOperations => operations;
export const packUpdateChecks = (): PackUpdateChecks => checks;
export const isProjectOperationActive = (): boolean => operations.active !== undefined;

/** From the pool files: the fleet cache learns about a new slot only after a refresh. */
function projectsOfSlots(slotIds: readonly string[]): Map<string, string> {
  const wanted = new Set(slotIds);
  const slots = readSlotPools().flatMap(({ pool }) =>
    Array.isArray(pool.slots) ? pool.slots : [],
  );
  return new Map(
    slots.flatMap((slot) =>
      slot?.project && wanted.has(slot.id) ? [[slot.id, slot.project] as const] : [],
    ),
  );
}

/** Refuse new work while a pack hook updates the farm, or an import replaces this project. */
export function assertFarmAdmissionOpen(target: { project?: string } | { slotId: string }): void {
  assertPackAutoUpdateAdmissionOpen();
  if (operations.active?.state !== 'applying') return;
  const project =
    'slotId' in target ? projectsOfSlots([target.slotId]).get(target.slotId) : target.project;
  if (project !== undefined && operations.holds(project))
    throw new GatewayMethodError(
      'FARM_UPDATING',
      `${project} is being imported or updated; retry when it finishes`,
    );
}

/** An apply replaces files a slot prepare is reading. Runs are the engine's own check. */
export function assertNoActivePrepares(projects: readonly string[]): void {
  if (activePrepareSlots.size === 0) return;
  const owners = projectsOfSlots([...activePrepareSlots]);
  const slots = [...owners].flatMap(([slot, project]) =>
    projects.includes(project) ? [slot] : [],
  );
  if (slots.length > 0)
    throw new GatewayMethodError(
      'PROJECT_BUSY',
      `${slots.join(', ')} ${slots.length === 1 ? 'is' : 'are'} being prepared; retry when that finishes`,
    );
}
