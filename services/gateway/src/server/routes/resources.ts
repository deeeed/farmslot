// resources.ts — Resources, machine pause, runtime capabilities/posture, and recipe routes

import {
  type ComputerUseApproveParams,
  type ComputerUseInstallParams,
  type ComputerUseRevokeParams,
  type DeviceInventoryParams,
  type MachinePauseExecuteParams,
  type MachinePausePreviewParams,
  type MachinePauseRestoreParams,
  type MachinePauseStatusParams,
  Methods,
  type RecipeCancelParams,
  type RecipeCommandParams,
  type RecipeProjectHookCommandParams,
  type RecipeProjectHookRunParams,
  type RecipeRerunParams,
  type ResourceCleanupParams,
  type ResourceControlParams,
  type ResourceHealthParams,
  type ResourceListParams,
  type ResourcePressureHistoryParams,
  type ResourcePressureSnapshotParams,
  type ResourceWatchSetEnabledParams,
  type RuntimeCapabilityAcquireParams,
  type RuntimeCapabilityListParams,
  type RuntimeCapabilityReleaseParams,
  type RuntimeCapabilityStatusParams,
  type RuntimeCapabilityStopWarmParams,
  type RuntimePostureApplyParams,
  type RuntimePosturePreviewParams,
  type RuntimePostureStatusParams,
} from '@farmslot/protocol';

import {
  computerUseApprove,
  computerUseInstall,
  computerUseRevoke,
} from '../../computer-use/methods.js';
import {
  machinePauseExecute,
  machinePausePreview,
  machinePauseRestore,
  machinePauseStatus,
} from '../../machine-parking/service.js';
import {
  recipeCancel,
  recipeCommand,
  recipeProjectHookCommand,
  recipeProjectHookRun,
  recipeRerun,
} from '../../methods/recipe.js';
import {
  resourceCleanup,
  resourceControl,
  resourceDeviceInventory,
  resourceHealth,
  resourceList,
  resourcePressureHistory,
  resourcePressureSnapshot,
  resourceWatchSetEnabled,
} from '../../methods/resource.js';
import {
  runtimeCapabilityAcquire,
  runtimeCapabilityList,
  runtimeCapabilityRelease,
  runtimeCapabilityStatus,
  runtimeCapabilityStopWarm,
} from '../../methods/runtime-capabilities.js';
import { runtimeCapabilityClaims } from '../../methods/runtime-capability-claims.js';
import {
  runtimePostureApply,
  runtimePosturePreview,
  runtimePostureStatus,
} from '../../methods/runtime-posture.js';
import { personAuthority } from '../../security/person-request.js';
import { currentSessionPrincipal } from '../../security/work-originator.js';

import type { DomainRouteTable } from './types.js';

export const resourcesRoutes: DomainRouteTable = {
  // Resources & device inventory
  [Methods.RESOURCE_LIST]: (p) => resourceList(p as ResourceListParams),
  [Methods.RESOURCE_CONTROL]: (p) => resourceControl(p as ResourceControlParams),
  [Methods.RESOURCE_HEALTH]: (p) => resourceHealth(p as ResourceHealthParams),
  [Methods.RESOURCE_CLEANUP]: (p) => resourceCleanup(p as ResourceCleanupParams),
  [Methods.RESOURCE_WATCH_SET_ENABLED]: (p) =>
    resourceWatchSetEnabled(p as ResourceWatchSetEnabledParams),
  [Methods.RESOURCE_PRESSURE_SNAPSHOT]: (p) =>
    resourcePressureSnapshot(p as ResourcePressureSnapshotParams),
  [Methods.RESOURCE_PRESSURE_HISTORY]: (p) =>
    resourcePressureHistory(p as ResourcePressureHistoryParams),
  [Methods.RESOURCE_DEVICE_INVENTORY]: (p) => resourceDeviceInventory(p as DeviceInventoryParams),

  // Machine pause / parking
  [Methods.MACHINE_PAUSE_PREVIEW]: (p) => machinePausePreview(p as MachinePausePreviewParams),
  [Methods.MACHINE_PAUSE_EXECUTE]: (p) => machinePauseExecute(p as MachinePauseExecuteParams),
  [Methods.MACHINE_PAUSE_STATUS]: (p) =>
    machinePauseStatus((p as MachinePauseStatusParams).machine),
  [Methods.MACHINE_PAUSE_RESTORE]: (p) => machinePauseRestore(p as MachinePauseRestoreParams),

  // Runtime capabilities & posture
  [Methods.RUNTIME_CAPABILITY_LIST]: (p) => runtimeCapabilityList(p as RuntimeCapabilityListParams),
  [Methods.RUNTIME_CAPABILITY_ACQUIRE]: (p) =>
    runtimeCapabilityAcquire(p as RuntimeCapabilityAcquireParams),
  [Methods.RUNTIME_CAPABILITY_RELEASE]: (p) =>
    runtimeCapabilityRelease(p as RuntimeCapabilityReleaseParams),
  [Methods.RUNTIME_CAPABILITY_STATUS]: (p) =>
    runtimeCapabilityStatus(p as RuntimeCapabilityStatusParams),
  [Methods.RUNTIME_CAPABILITY_CLAIMS]: (p) => runtimeCapabilityClaims(p, currentSessionPrincipal()),
  [Methods.RUNTIME_CAPABILITY_STOP_WARM]: (p) =>
    runtimeCapabilityStopWarm(p as RuntimeCapabilityStopWarmParams),
  [Methods.RUNTIME_POSTURE_STATUS]: (p) => runtimePostureStatus(p as RuntimePostureStatusParams),
  [Methods.RUNTIME_POSTURE_PREVIEW]: (p) => runtimePosturePreview(p as RuntimePosturePreviewParams),
  [Methods.RUNTIME_POSTURE_APPLY]: (p) => runtimePostureApply(p as RuntimePostureApplyParams),

  // Computer use (ADR-090)
  [Methods.COMPUTER_USE_INSTALL]: (p) => computerUseInstall(p as ComputerUseInstallParams),
  [Methods.COMPUTER_USE_APPROVE]: (p, ctx) => {
    personAuthority(ctx.authRuntime, ctx.state, 'allow computer use');
    return computerUseApprove(p as ComputerUseApproveParams);
  },
  [Methods.COMPUTER_USE_REVOKE]: (p) => computerUseRevoke(p as ComputerUseRevokeParams),

  // Recipes
  [Methods.RECIPE_RERUN]: (p, { emit }) => recipeRerun(p as RecipeRerunParams, emit),
  [Methods.RECIPE_COMMAND]: (p) => recipeCommand(p as RecipeCommandParams),
  [Methods.RECIPE_PROJECT_HOOK_COMMAND]: (p) =>
    recipeProjectHookCommand(p as RecipeProjectHookCommandParams),
  [Methods.RECIPE_PROJECT_HOOK_RUN]: (p) => recipeProjectHookRun(p as RecipeProjectHookRunParams),
  [Methods.RECIPE_CANCEL]: (p) => recipeCancel(p as RecipeCancelParams),
};
