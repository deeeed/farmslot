import path from 'node:path';

import type {
  MachinePauseRecoveryHandle,
  MachinePauseTerminalRecoveryHandle,
  ResourcePressureMachine,
  Run,
  SlotResource,
} from '@farmslot/protocol';

import { selectAgentContext, upsertAgentContext } from '../agents/contexts.js';
import { loadProjectVars, loadSlotVars, resolveProjectRuntimeDir } from '../core/config.js';
import { resolveTmuxSession } from '../core/tmux.js';
import { blindTrialWorkerBoundary } from '../evals/blind-git.js';
import { readMachinePressure } from '../fleet/pressure-read.js';
import { pollSlotResources, resolveSlotResources } from '../fleet/resource-manager.js';
import { isGateHeldPublicationRun } from '../run-engine/gate-held-lifecycle.js';
import { explicitPiHarnessProfileForRun, modelQuestionsForRun } from '../runners/launch-command.js';
import {
  inspectNativeParkHandle,
  reloadNativeWorkerForPark,
  resolveNativeParkHandle,
} from '../runners/native/worker-parking.js';
import { normalizeRunner, runnerSupportsNativeTaskReuse } from '../runners/registry.js';
import { inspectRunnerRecovery, reloadRunnerForPark } from '../runners/session-lifecycle.js';
import { resolveRunRetainedSessionBinding } from '../runners/session-process.js';
import { persistRunNow, runsDirectory, updateRun } from '../runs/store.js';

import { type MachineParkingIntentJournal, MachineParkingIntentJournalStore } from './journal.js';
import type { MachineParkingRecoveryProof, RunnerReloadInspection } from './types.js';

export const intentJournalStore = new MachineParkingIntentJournalStore(runsDirectory());

export async function defaultLoadIntentJournals(): Promise<MachineParkingIntentJournal[]> {
  const result = await intentJournalStore.load();
  for (const issue of result.quarantined) {
    console.error(
      `[machine-pause] quarantined malformed intent journal ${issue.file}: ${issue.reason}`,
    );
  }
  return result.journals;
}

export async function broadcast(event: string, payload: unknown): Promise<void> {
  const { broadcastEvent } = await import('../server.js');
  broadcastEvent(event, payload);
}

export async function defaultPressure(
  machine: string,
): Promise<ResourcePressureMachine | undefined> {
  try {
    // Shared 1s-deduped read so machine relief and dispatch admission never
    // multiply the expensive snapshot work for the same machine.
    return await readMachinePressure(machine);
  } catch (error) {
    // Pressure is optional response context. A sampling failure must not turn an already-durable
    // park/restore mutation into a reported RPC failure.
    console.warn(
      `[machine-pause] pressure refresh failed for ${machine}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export async function defaultObserveResources(slotId: string): Promise<SlotResource[]> {
  await pollSlotResources(slotId, { probeInactiveSimulators: true });
  return resolveSlotResources(slotId);
}

export async function defaultResolveRecoveryHandle(run: Run): Promise<MachinePauseRecoveryHandle> {
  if (run.transport === 'native') return resolveNativeParkHandle(run);
  if (!run.slotId) throw new Error('run has no slot');
  const context = selectAgentContext(run, { role: 'primary' });
  if (!context?.target) throw new Error('primary agent context has no exact tmux target');
  if (!context.target.paneId) throw new Error('primary agent context has no exact tmux pane id');
  const rawRunnerId = context.runner ?? run.metrics.runner;
  if (!rawRunnerId?.trim()) throw new Error('run has no persisted runner identity');
  const runnerId = normalizeRunner(rawRunnerId);
  const binding = resolveRunRetainedSessionBinding(run, context);
  if (!binding.binding) throw new Error(binding.reason ?? 'no persisted runner session binding');
  const vars = await loadSlotVars(run.slotId);
  const expectedSession = await resolveTmuxSession(run.slotId, vars, { strict: true });
  if (context.target.session !== expectedSession) {
    throw new Error(
      `agent target session '${context.target.session}' does not own slot session '${expectedSession}'`,
    );
  }
  const projectVars = await loadProjectVars(run.project);
  const { resolveDispatchSafetyTier } = await import('../methods/dispatch/safety-tier.js');
  const safetyTier = resolveDispatchSafetyTier({
    runTier: run.safetyTier,
    projectDefaultRaw: projectVars.projectJson.default_safety_tier,
  });
  const handle: MachinePauseRecoveryHandle = {
    version: 1,
    runnerId,
    contextId: context.id,
    sessionId: binding.binding.runnerSessionId,
    sessionPath: binding.binding.runnerSessionPath,
    target: { ...structuredClone(context.target), paneId: context.target.paneId },
    model: context.model ?? run.metrics.model ?? null,
    ...(run.effort ? { effort: run.effort } : {}),
    ...(safetyTier ? { safetyTier } : {}),
    runtimeDir: await resolveProjectRuntimeDir(run.project),
    ...(run.taskFile ? { taskDir: path.posix.dirname(run.taskFile) } : {}),
    capturedAt: new Date().toISOString(),
  };
  await defaultInspectRecoveryHandle(
    run,
    handle,
    isGateHeldPublicationRun(run) || run.status === 'needs-decision' || run.status === 'blocked'
      ? 'stopped-or-live'
      : 'live',
  );
  return handle;
}

export async function defaultInspectRecoveryHandle(
  run: Run,
  handle: MachinePauseRecoveryHandle,
  expectedRunnerState: 'live' | 'stopped' | 'stopped-or-live',
): Promise<void> {
  if (handle.version === 2) {
    await inspectNativeParkHandle(run, handle, expectedRunnerState);
    return;
  }
  if (!run.slotId) throw new Error('run has no slot');
  const vars = await loadSlotVars(run.slotId);
  const session = await resolveTmuxSession(run.slotId, vars, { strict: true });
  if (session !== handle.target.session) {
    throw new Error(
      `slot session changed from '${handle.target.session}' to '${session}'; recovery handle is stale`,
    );
  }
  const inspection = await inspectRunnerRecovery({
    vars,
    runnerId: handle.runnerId,
    recoveryHandle: handle,
    expectedRunnerState,
  });
  if (!inspection.supported) throw new Error(inspection.reason ?? 'runner recovery unsupported');
}

/** Exported for its reload-option wiring test. */
export async function defaultReloadRunner(
  run: Run,
  handle: MachinePauseRecoveryHandle,
  continuationPrompt: string,
): Promise<MachineParkingRecoveryProof> {
  if (handle.version === 2) return reloadNativeWorkerForPark(run, handle, continuationPrompt);
  if (!run.slotId) throw new Error('run has no slot');
  const vars = await loadSlotVars(run.slotId);
  const slotId = run.slotId;
  const assertSessionCurrent = async () => {
    const session = await resolveTmuxSession(slotId, vars, { strict: true });
    if (session !== handle.target.session) {
      throw new Error(
        `slot session changed from '${handle.target.session}' to '${session}'; refusing session reload`,
      );
    }
  };
  const retainedRole = run.agentContexts?.find((context) => context.id === handle.contextId)?.role;
  const result = await reloadRunnerForPark({
    vars,
    recoveryHandle: handle,
    initialPrompt: continuationPrompt,
    beforeRespawn: assertSessionCurrent,
    blindTrialBoundary: blindTrialWorkerBoundary(run, retainedRole),
    modelQuestions: modelQuestionsForRun(run),
    harnessProfileId: explicitPiHarnessProfileForRun(run, handle.runnerId),
  });
  if (!result.ok) throw new Error(result.error);
  if (!result.live || result.acknowledgement.kind !== 'structured') {
    throw new Error('runner reload returned without structured acceptance and live-target proof');
  }
  return {
    sessionId: result.sessionId,
    live: true,
    acknowledgement: structuredClone(result.acknowledgement),
    acceptedAt: new Date().toISOString(),
  };
}

/**
 * Runner-capability-first gate for parking a gate-held worker: the registry's
 * declared graceful exit + persisted session reload, read through the shared
 * runner inspection with no handle probe and no runner-name branch. A runner
 * that declares neither fails closed.
 */
export async function defaultInspectRunnerReload(run: Run): Promise<RunnerReloadInspection> {
  if (run.transport === 'native') {
    const runnerId = run.metrics.runner ?? 'unknown';
    return {
      runnerId,
      supported: runnerSupportsNativeTaskReuse(runnerId),
      reason: 'Native parking requires task leases and saved-conversation recovery',
    };
  }
  // Declaration-only: no slot vars, no exec, no session probe. The registry
  // answers this from RunnerDefinition alone.
  const inspection = await inspectRunnerRecovery({
    runnerId: run.metrics.runner,
    recoveryHandle: null,
  });
  const runnerId = inspection.runnerId || (run.metrics.runner?.trim() ?? 'unknown');
  const supported = inspection.gracefulStop.supported && inspection.sessionReload.supported;
  if (supported) return { runnerId, supported: true };
  return {
    runnerId,
    supported: false,
    reason: !inspection.gracefulStop.supported
      ? `runner '${runnerId}' declares no graceful exit capability`
      : `runner '${runnerId}' declares no persisted session reload capability`,
  };
}

export async function parkHostOptions(run: Run, handle: MachinePauseTerminalRecoveryHandle) {
  if (!run.slotId) throw new Error('run has no slot');
  return { vars: await loadSlotVars(run.slotId), recoveryHandle: handle };
}

export async function rebindDefaultAgentContextTarget(
  run: Run,
  handle: MachinePauseRecoveryHandle,
): Promise<void> {
  if (handle.version === 2) {
    await inspectNativeParkHandle(run, handle, 'stopped-or-live');
    const context = run.agentContexts?.find((item) => item.id === handle.contextId);
    if (!context) throw new Error('Native restore context is missing');
    const relocatedPath = (value: string | null | undefined) =>
      handle.relocation && value?.startsWith(handle.relocation.fromCwd + '/')
        ? handle.cwd + value.slice(handle.relocation.fromCwd.length)
        : value;
    await upsertAgentContext(run.id, context.role, {
      id: context.id,
      target: null,
      taskFile: relocatedPath(context.taskFile),
      signalFile: relocatedPath(context.signalFile),
    });
    const activeTaskFile = relocatedPath(run.activeTaskFile) ?? undefined;
    if (activeTaskFile !== run.activeTaskFile) {
      await persistRunNow(updateRun(run.id, { activeTaskFile }), 'native relocated active task');
    }
    return;
  }
  const context = run.agentContexts?.find((candidate) => candidate.id === handle.contextId);
  if (!context) {
    throw new Error(`run ${run.id} has no agent context '${handle.contextId}' to re-bind`);
  }
  await upsertAgentContext(run.id, context.role, {
    id: context.id,
    target: structuredClone(handle.target),
  });
}
