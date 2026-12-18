import { randomUUID } from 'node:crypto';

import { adoptedPublicationTarget, isPressureAdmissionRejected } from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../core/config.js';
import {
  claimSlotStatusIf,
  readSlotRow,
  resetSlotIf,
  SLOT_PHASE_RELEASING,
} from '../core/index.js';
import { resolveTmuxSession } from '../core/tmux.js';
import { executeResourceControl } from '../fleet/resource-manager.js';
import { loadFleetStatus, loadProjectConfigs } from '../fleet/state.js';
import { withRunTransitionWhileMachineHeld } from '../run-lifecycle/transition-coordinator.js';
import {
  inspectNativeParkHandle,
  inspectNativeParkTarget,
  rehomeNativeParkHandle,
  stopNativeWorkerForPark,
} from '../runners/native/worker-parking.js';
import { runnerSessionPortability } from '../runners/registry.js';
import {
  inspectRunnerParkHost,
  rehostRunnerParkTarget,
  RunnerParkStopError,
  runnerRunningForPark,
  stopRunnerForPark,
} from '../runners/session-lifecycle.js';
import { getAllRuns, getRun, persistRunNow, updateRun } from '../runs/store.js';
import {
  getRuntimeCapabilityRegistryIfRegistered,
  runtimeCapabilityAcquire,
  runtimeCapabilityRelease,
  runtimeCapabilityStatus,
} from '../runtime-capabilities/registry-handle.js';
import { heldSharedWindowIds } from '../runtime-capabilities/shared-devices/windows.js';

import { launchColdContinuationWorker, resolveColdContinuationHost } from './cold-continuation.js';
import {
  broadcast,
  defaultInspectRecoveryHandle,
  defaultInspectRunnerReload,
  defaultLoadIntentJournals,
  defaultObserveResources,
  defaultPressure,
  defaultReloadRunner,
  defaultResolveRecoveryHandle,
  intentJournalStore,
  parkHostOptions,
  rebindDefaultAgentContextTarget,
} from './default-runner-deps.js';
import { getMachineParkingMethodPort } from './method-ports.js';
import { messageOf } from './state-helpers.js';
import type {
  MachineParkingDependencies,
  SlotCommandExecutor,
  SlotFreeKey,
  SlotScoringAdapter,
} from './types.js';
import { createDefaultWorkspaceOps } from './workspace-ops.js';

let slotScoringPromise: Promise<SlotScoringAdapter> | undefined;

export function loadSlotScoring(): Promise<SlotScoringAdapter> {
  if (!slotScoringPromise) {
    slotScoringPromise = import('../dispatch/slot-scoring.js').then((mod) => ({
      activeRunSlotIds: mod.activeRunSlotIds,
      findBestSlot: mod.findBestSlot,
      parkPreservedSlotIds: mod.parkPreservedSlotIds,
      slotClaimBlockedByRelease: mod.slotClaimBlockedByRelease,
    }));
  }
  return slotScoringPromise;
}

/**
 * CAS on the exact owner: a slot re-claimed between the park's last resource
 * stop and this write belongs to its new owner, and freeing must not touch a
 * pending handoff reservation or a teardown already fencing the slot.
 * ADR-080 B5: and on the key. The epoch must be the one the park recorded and
 * the run's current park the operation that journalled the free.
 */
function freeSlotOwnershipByKey(key: SlotFreeKey): Promise<boolean> {
  return resetSlotIf(
    key.slotId,
    (slot) =>
      slot.current_run_id === key.runId &&
      Number(slot.slot_epoch) === key.slotEpoch &&
      getRun(key.runId)?.park?.operationId === key.operationId &&
      slot.phase !== SLOT_PHASE_RELEASING &&
      !(typeof slot.handoff_run_id === 'string' && slot.handoff_run_id),
  );
}

/** ADR-080 B5: shared-device windows the run still holds open. */
async function sharedWindowsHeld(runId: string): Promise<string[]> {
  const registry = getRuntimeCapabilityRegistryIfRegistered();
  const snapshot = registry ? await registry.snapshot() : undefined;
  return snapshot ? heldSharedWindowIds(snapshot, runId) : [];
}

export function createDefaultDependencies(
  execSlot: SlotCommandExecutor,
): MachineParkingDependencies {
  const workspaceOps = createDefaultWorkspaceOps(execSlot);

  return {
    now: () => new Date().toISOString(),
    operationId: () => `machine-park-${randomUUID()}`,
    allRuns: getAllRuns,
    getRun,
    loadFleet: loadFleetStatus,
    updatePark: (runId, park) => updateRun(runId, { park }),
    setRunSlot: (runId, slotId) => updateRun(runId, { slotId }),
    sessionPortability: runnerSessionPortability,
    rehomeNativeHandle: rehomeNativeParkHandle,
    projectConfigs: async () => {
      const { projectConfigsFromProjects } = await import('../dispatch/slot-scoring.js');
      return projectConfigsFromProjects(await loadProjectConfigs());
    },
    resolveSlotSession: async (slotId) =>
      resolveTmuxSession(slotId, await loadSlotVars(slotId), { strict: true }),
    pressureRejectedMachines: async (machines) => {
      const { capturePressureAdmissionDecisionsLightweight } =
        await import('../dispatch/pressure-admission.js');
      const decisions = await capturePressureAdmissionDecisionsLightweight([...machines]);
      return new Set(
        [...decisions]
          .filter(([, decision]) => isPressureAdmissionRejected(decision))
          .map(([machine]) => machine),
      );
    },
    persistRun: persistRunNow,
    writeIntentJournal: (kind, records, scopeId) =>
      intentJournalStore.write(kind, records, scopeId),
    deleteIntentJournal: (machine, kind, operationId, scopeId) =>
      intentJournalStore.delete(machine, kind, operationId, scopeId),
    loadIntentJournals: defaultLoadIntentJournals,
    emit: broadcast,
    pressure: defaultPressure,
    observeResources: defaultObserveResources,
    capabilityStatus: (slotId, runId) =>
      runtimeCapabilityStatus({ slotId, ...(runId ? { ownerRunId: runId } : {}) }),
    releaseCapability: ({ slotId, runId, leaseId, capabilityId, keepWarm }) =>
      runtimeCapabilityRelease({
        slotId,
        ownerRunId: runId,
        leaseId,
        capabilityId,
        keepWarm: keepWarm ?? false,
      }),
    acquireCapability: (params) => runtimeCapabilityAcquire(params),
    inspectRunnerReload: defaultInspectRunnerReload,
    inspectParkWorkspace: workspaceOps.inspectParkWorkspace,
    detachParkedWorkspace: workspaceOps.detachParkedWorkspace,
    enqueueRestore: async (params) => {
      const { enqueueRestore } = await import('../backlog/dispatch-queue.js');
      return enqueueRestore(params);
    },
    onSlotFreed: () => {
      import('../backlog/dispatch-queue.js')
        .then(({ tryDispatchNext }) => tryDispatchNext())
        .catch((error: unknown) => {
          console.warn(`[machine-pause] dispatch wake after slot free failed: ${messageOf(error)}`);
        });
    },
    hasQueuedSameProjectWork: async (project, machine, excludeRunId) => {
      const { hasQueuedSameProjectWork } = await import('../backlog/dispatch-queue.js');
      return hasQueuedSameProjectWork(project, machine, excludeRunId);
    },
    setRunDetachedCiWatch: (runId, detachedCiWatch) =>
      updateRun(runId, {
        detachedCiWatch,
        ...(!detachedCiWatch ? { detachedWatchDelta: undefined } : {}),
      }),
    resolveDetachedCiRepo: async (run) => {
      const adopted = adoptedPublicationTarget(run)?.repository;
      if (adopted) return adopted;
      try {
        const pv = await loadProjectVars(run.project);
        const repo = pv.projectJson.ci?.repo;
        return typeof repo === 'string' && repo.trim() ? repo.trim() : undefined;
      } catch {
        return undefined;
      }
    },
    inspectColdContinuationHost: async (run, handle) => {
      if (handle.version === 2) {
        return { ok: true, disposition: 'rehost', recoveryHandle: handle };
      }
      if (!run.slotId) return { ok: false, reason: 'run has no slot for cold continuation' };
      return resolveColdContinuationHost(await loadSlotVars(run.slotId), handle, false);
    },
    rehostColdContinuationTarget: async (run, handle) => {
      if (handle.version === 2) {
        return { ok: true, disposition: 'rehost', recoveryHandle: handle };
      }
      if (!run.slotId) return { ok: false, reason: 'run has no slot for cold continuation' };
      return resolveColdContinuationHost(await loadSlotVars(run.slotId), handle, true);
    },
    readColdContinuationArtifacts: workspaceOps.readColdContinuationArtifacts,
    reloadColdContinuation: async (run, handle, continuationPrompt, record) => {
      if (!run.slotId) throw new Error('run has no slot for cold continuation');
      return launchColdContinuationWorker({
        run,
        record,
        handle,
        continuationPrompt,
        vars: await loadSlotVars(run.slotId),
      });
    },
    slotRow: readSlotRow,
    reattachParkedWorkspace: workspaceOps.reattachParkedWorkspace,
    freeSlotOwnership: freeSlotOwnershipByKey,
    sharedWindowsHeld,
    // The mirror of the free, and CAS'd for the same reason: exclusivity is
    // decided INSIDE the serialized write, so a dispatch claim landing between
    // the eligibility read and this write wins rather than being clobbered. The
    // fields are the ones fleet refresh would republish from the run store, so
    // the slot stops looking free the instant the claim lands instead of at the
    // next refresh.
    claimSlotOwnership: async (run, slotId) => {
      const [{ slotClaimBlockedByRelease }, { slotOwnershipFieldsForRun }] = await Promise.all([
        loadSlotScoring(),
        import('../fleet/slot-ownership.js'),
      ]);
      const { claimed } = await claimSlotStatusIf(
        slotId,
        (slot) =>
          !(typeof slot.current_run_id === 'string' && slot.current_run_id) &&
          slot.lifecycle === 'ready' &&
          slotClaimBlockedByRelease(slot) === null &&
          !(typeof slot.handoff_run_id === 'string' && slot.handoff_run_id),
        slotOwnershipFieldsForRun(run),
      );
      return claimed;
    },
    preservedBranchTip: workspaceOps.preservedBranchTip,
    inspectParkHost: async (run, handle, ownership) => {
      if (handle.version === 2) {
        await inspectNativeParkTarget(run, handle);
        return { ok: true, disposition: 'exact', recoveryHandle: handle };
      }
      return inspectRunnerParkHost({
        ...(await parkHostOptions(run, handle)),
        ...(ownership ? { ownership } : {}),
      });
    },
    rehostParkTarget: async (run, handle, ownership) => {
      if (handle.version === 2) {
        await inspectNativeParkTarget(run, handle);
        return { ok: true, disposition: 'exact', recoveryHandle: handle };
      }
      return rehostRunnerParkTarget({
        ...(await parkHostOptions(run, handle)),
        ...(ownership ? { ownership } : {}),
      });
    },
    // Lazily imported: the posture reconciler reaches machine parking for the
    // `parked` posture, and a static edge back would close that loop at load.
    recordParkRestoredPosture: async (runId) => {
      const { getRunResourcePostureReconciler } =
        await import('../runtime-capabilities/posture-runtime.js');
      await getRunResourcePostureReconciler().recordParkRestored(runId);
    },
    rebindAgentContextTarget: rebindDefaultAgentContextTarget,
    resolveRecoveryHandle: defaultResolveRecoveryHandle,
    inspectRecoveryHandle: defaultInspectRecoveryHandle,
    pauseRun: (runId, emit) =>
      withRunTransitionWhileMachineHeld(runId, async () => {
        await getMachineParkingMethodPort('runPauseTransitionLocked')({ runId }, emit, {
          machineParkingPause: true,
        });
      }),
    resumeRun: (runId, emit, options) =>
      withRunTransitionWhileMachineHeld(runId, async () => {
        return getMachineParkingMethodPort('runResumeTransitionLocked')({ runId }, emit, {
          machineParkingRestore: true,
          suppressMonitorNudge: options.suppressMonitorNudge,
        });
      }),
    stopRunner: async (run, handle) => {
      if (handle.version === 2) return stopNativeWorkerForPark(run, handle);
      if (!run.slotId) throw new Error('run has no slot');
      const vars = await loadSlotVars(run.slotId);
      const result = await stopRunnerForPark({ vars, recoveryHandle: handle });
      if (!result.ok) throw new RunnerParkStopError(result.code, result.error);
    },
    reloadRunner: defaultReloadRunner,
    runnerRunning: async (run, handle) => {
      if (handle.version === 2) {
        const snapshot = await inspectNativeParkHandle(run, handle, 'stopped-or-live');
        return snapshot.session.processStopped ? 'stopped' : 'running';
      }
      if (!run.slotId) return 'unknown';
      return runnerRunningForPark({ vars: await loadSlotVars(run.slotId), recoveryHandle: handle });
    },
    prepareIdleDevServers: async (slotId, runId) => {
      const { ensureWorkerContinuationReady } = await import('../runners/continuation-ready.js');
      await ensureWorkerContinuationReady(slotId, runId);
    },
    stopResource: (slotId, resourceId) => executeResourceControl(slotId, resourceId, 'shutdown'),
    startResource: (slotId, resourceId) => executeResourceControl(slotId, resourceId, 'boot'),
  };
}
