// fleet-slots.ts — Fleet status/refresh, slot lifecycle, provider accounts, task progress routes

import {
  Events,
  type FleetHealthRefreshParams,
  type FleetPrSummaryParams,
  type FleetRefreshSlotsCancelParams,
  type FleetRefreshSlotsParams,
  type FleetStatusParams,
  type FleetWorktreesPruneParams,
  Methods,
  type ProviderAccountsSnapshotParams,
  type SlotActionListParams,
  type SlotActionRunParams,
  type SlotAutoRefreshParams,
  type SlotCaptureScreenshotParams,
  type SlotCheckParams,
  type SlotClaimManualParams,
  type SlotCleanupParams,
  type SlotFixtureRefreshParams,
  type SlotMonitorParams,
  type SlotPrepareParams,
  type SlotPrepareStatusParams,
  type SlotRecycleParams,
  type SlotRefreshParams,
  type SlotReleaseManualParams,
  type SlotReleaseParams,
  type SlotReopenParams,
  type SlotShowParams,
  type SlotSoftRefreshParams,
  type TaskProgressParams,
} from '@farmslot/protocol';
import { entitySyncRead } from '@farmslot/protocol/client-cache';

import { GatewayMethodError } from '../../core/method-error.js';
import { slotCleanup } from '../../fleet/slot-cleanup.js';
import { fleetStatusIds, fleetStatusVersions } from '../../fleet/slot-entities.js';
import { slotEntityBase } from '../../fleet/state.js';
import { fleetWorktreesPrune } from '../../fleet/worktree-prune.js';
import { fleetHealthGet, fleetHealthRefresh } from '../../health/fleet-health.js';
import {
  fleetRefresh,
  fleetStatus,
  refreshServedWorkspaceObservations,
  refreshStaleFleet,
} from '../../methods/fleet.js';
import {
  fleetPrSummary,
  fleetRefreshSlots,
  fleetRefreshSlotsCancel,
} from '../../methods/fleet-refresh.js';
import {
  providerAccountsResetOptions,
  providerAccountsUseReset,
} from '../../methods/provider-account-resets.js';
import { providerAccountsSnapshot } from '../../methods/provider-accounts.js';
import {
  slotAutoRefresh,
  slotCaptureScreenshot,
  slotCheck,
  slotClaimManual,
  slotFixtureRefresh,
  slotMonitor,
  slotOpenEditor,
  slotPrepare,
  slotPrepareStatus,
  slotRecycle,
  slotRefresh,
  slotRelease,
  slotReleaseManual,
  slotReopen,
  slotShow,
  slotSoftRefresh,
} from '../../methods/slot.js';
import { slotParked } from '../../methods/slot/parked.js';
import { slotActionList, slotActionRun } from '../../methods/slot-actions.js';
import { taskProgress } from '../../methods/task.js';
import { upstreamObservers } from '../../resources/upstream-observers.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';

import type { DomainRouteTable } from './types.js';

export const fleetSlotsRoutes: DomainRouteTable = {
  // Fleet
  [Methods.FLEET_STATUS]: async (p, { broadcast, nextEventSeq }) => {
    const read = entitySyncRead(p);
    if (!read.ok) throw new GatewayMethodError('INVALID_PARAMS', `fleet.status ${read.message}`);
    if (read.shape && 'versions' in read.shape) {
      const listing = await fleetStatusVersions();
      refreshServedWorkspaceObservations();
      const served = slotEntityBase();
      if (served) refreshStaleFleet(served);
      return listing;
    }
    if (read.shape) return fleetStatusIds(read.shape.ids);
    return fleetStatus(p as FleetStatusParams, undefined, (fleet) =>
      broadcast({
        type: 'event',
        event: Events.FLEET_UPDATED,
        payload: { fleet },
        seq: nextEventSeq(),
      }),
    );
  },
  [Methods.FLEET_REFRESH]: () => fleetRefresh(),
  [Methods.FLEET_HEALTH_GET]: () => fleetHealthGet(),
  [Methods.FLEET_HEALTH_REFRESH]: (p) => fleetHealthRefresh(p as FleetHealthRefreshParams),
  [Methods.FLEET_REFRESH_SLOTS]: (p, { emit }) =>
    fleetRefreshSlots(p as FleetRefreshSlotsParams, emit),
  [Methods.FLEET_REFRESH_SLOTS_CANCEL]: (p) =>
    fleetRefreshSlotsCancel(p as FleetRefreshSlotsCancelParams),
  [Methods.FLEET_PR_SUMMARY]: (p) => fleetPrSummary(p as FleetPrSummaryParams),
  [Methods.FLEET_WORKTREES_PRUNE]: (p) => fleetWorktreesPrune(p as FleetWorktreesPruneParams),
  [Methods.PROVIDER_ACCOUNTS_SNAPSHOT]: (p, { state }) =>
    providerAccountsSnapshot(p as ProviderAccountsSnapshotParams, {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.PROVIDER_ACCOUNTS_SNAPSHOT),
    }),
  [Methods.PROVIDER_ACCOUNTS_RESET_OPTIONS]: (p) => providerAccountsResetOptions(p),
  [Methods.PROVIDER_ACCOUNTS_USE_RESET]: (p, { authRuntime, state }) =>
    providerAccountsUseReset(p, {
      principal: authorizeGatewayMethod(authRuntime, state, Methods.PROVIDER_ACCOUNTS_USE_RESET),
      clientKind: state.clientKind,
      clientName: state.clientName,
    }),

  // Slots
  [Methods.SLOT_CHECK]: (p, { emit }) => slotCheck(p as SlotCheckParams, emit),
  [Methods.SLOT_PREPARE]: (p, { emit }) => slotPrepare(p as SlotPrepareParams, emit),
  [Methods.SLOT_RELEASE]: (p, { emit }) => slotRelease(p as SlotReleaseParams, emit),
  [Methods.SLOT_CLAIM_MANUAL]: (p, { authRuntime, state, emit }) =>
    slotClaimManual(
      p as SlotClaimManualParams,
      authorizeGatewayMethod(authRuntime, state, Methods.SLOT_CLAIM_MANUAL),
      emit,
    ),
  [Methods.SLOT_RELEASE_MANUAL]: (p, { authRuntime, state, emit }) =>
    slotReleaseManual(
      p as SlotReleaseManualParams,
      authorizeGatewayMethod(authRuntime, state, Methods.SLOT_RELEASE_MANUAL),
      emit,
    ),
  [Methods.SLOT_PARKED]: (p, { emit }) => slotParked(p, emit),
  [Methods.SLOT_RECYCLE]: (p, { emit }) => slotRecycle(p as SlotRecycleParams, emit),
  [Methods.SLOT_REFRESH]: (p, { emit }) => slotRefresh(p as SlotRefreshParams, emit),
  [Methods.SLOT_FIXTURE_REFRESH]: (p, { emit }) =>
    slotFixtureRefresh(p as SlotFixtureRefreshParams, emit),
  [Methods.SLOT_MONITOR]: (p) => slotMonitor(p as SlotMonitorParams),
  [Methods.SLOT_SHOW]: (p, { emit }) => slotShow(p as SlotShowParams, emit),
  [Methods.SLOT_SOFT_REFRESH]: (p, { emit }) => slotSoftRefresh(p as SlotSoftRefreshParams, emit),
  [Methods.SLOT_REOPEN]: (p, { emit }) => slotReopen(p as SlotReopenParams, emit),
  [Methods.SLOT_AUTO_REFRESH]: (p) => slotAutoRefresh(p as SlotAutoRefreshParams),
  [Methods.SLOT_CAPTURE_SCREENSHOT]: (p) => slotCaptureScreenshot(p as SlotCaptureScreenshotParams),
  [Methods.SLOT_CLEANUP]: (p) => slotCleanup(p as SlotCleanupParams),
  [Methods.SLOT_PREPARE_STATUS]: (p) => slotPrepareStatus(p as SlotPrepareStatusParams),
  [Methods.SLOT_OPEN_EDITOR]: (p) => slotOpenEditor(p as { slotId: string; editor: string }),
  [Methods.SLOT_ACTION_LIST]: (p) => slotActionList(p as SlotActionListParams),
  [Methods.SLOT_ACTION_RUN]: (p) => slotActionRun(p as SlotActionRunParams),

  // Task progress
  [Methods.TASK_PROGRESS]: (p) => taskProgress(p as TaskProgressParams),
};
