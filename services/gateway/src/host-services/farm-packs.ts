// farm-packs.ts: the one owner of project imports, updates and pack checks in this gateway, and the
// admission they and the packs' own updaters hold.
import { invalidateProjectVarsCache, poolDirectory } from '@farmslot/slot-config';

import { GatewayMethodError } from '../core/method-error.js';
import { activePrepareSlots } from '../core/native-worker-exclusion.js';
import { invalidateMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { getCachedFleet } from '../fleet/state.js';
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

const projectOfSlot = (slotId: string) =>
  getCachedFleet()?.slots.find(({ slot }) => slot === slotId)?.project;

/** Refuse new work while a pack hook updates the farm, or an import replaces this project. */
export function assertFarmAdmissionOpen(target: { project?: string } | { slotId: string }): void {
  assertPackAutoUpdateAdmissionOpen();
  const project = 'slotId' in target ? projectOfSlot(target.slotId) : target.project;
  if (project !== undefined && operations.holds(project))
    throw new GatewayMethodError(
      'FARM_UPDATING',
      `${project} is being imported or updated; retry when it finishes`,
    );
}

/** An apply replaces files a slot prepare is reading. Runs are the engine's own check. */
export function assertNoActivePrepares(projects: readonly string[]): void {
  const slots = [...activePrepareSlots].filter((slotId) =>
    projects.includes(projectOfSlot(slotId) ?? ''),
  );
  if (slots.length > 0)
    throw new GatewayMethodError(
      'PROJECT_BUSY',
      `${slots.join(', ')} ${slots.length === 1 ? 'is' : 'are'} being prepared; retry when that finishes`,
    );
}
