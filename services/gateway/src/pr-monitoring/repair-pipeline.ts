import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_INTERRUPT,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_SEND,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import { decodeNativeWorkerLaunch } from '@farmslot/agent-runtime/native/worker-launch';
import {
  Events,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  PipelineSteps,
  type PRMonitor,
  type PRMonitorRepair,
  type PRRepairResourceGuardrails,
  type PRRepairTier,
  type PRRepairWorkspaceSnapshot,
  resolveRepairTier,
  type Run,
} from '@farmslot/protocol';

import { loadProjectConfig } from '../fleet/state.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { runWithPrincipalOwner } from '../security/work-originator.js';

import {
  buildTierRepairInstructions,
  countActiveLightRepairsOnMachine,
  inspectOffSlotPRRepairTarget,
  type OffSlotPRRepairAdmission,
  type OffSlotPRRepairAdmissionInput,
  resolveExecutionNodeIdForMachine,
  resolvePressureForMachine,
  setRepairWorkspacePressureProvider,
} from './repair-admission.js';
import {
  assertGatewayLocalRepairMachine,
  commitAndPushRepairChanges,
  resolveLocalRepairSourceRepo,
} from './repair-git.js';
import { markRepairWorktreeIdle, materializeRepairWorktree } from './repair-workspace.js';
import { getActivePRMonitoringService, type PRMonitoringService } from './service.js';

export {
  inspectOffSlotPRRepairTarget,
  type OffSlotPRRepairAdmission,
  type OffSlotPRRepairAdmissionInput,
  setRepairWorkspacePressureProvider,
};

export interface RepairWorkspaceWorkerContext {
  run: Run;
  monitor: PRMonitor;
  checkoutPath: string;
  taskFile: string;
  headBranch: string;
  expectedRemoteHeadSha: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  machine: string;
}

export type RepairWorkspaceWorkerExecutor = (
  ctx: RepairWorkspaceWorkerContext,
) => Promise<{ summary?: string }>;

export type RepairNativeRouter = (
  owner: string,
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

interface RepairWorkspaceStepState {
  workspaceId: string;
  checkoutPath: string;
  headBranch: string;
  expectedRemoteHeadSha: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  machine: string;
  remoteName: string;
  taskFile?: string;
  sessionId?: string;
  sessionGeneration?: string;
  commandId?: string;
  leaseId?: string;
  executionNodeId?: string;
}

let testWorkerExecutor: RepairWorkspaceWorkerExecutor | undefined;
let testSourceRepoResolver: ((project: string, machine: string) => Promise<string>) | undefined;
let nativeRouterOverride: RepairNativeRouter | undefined;
let pollIntervalOverrideMs: number | undefined;
export const setRepairWorkspaceWorkerExecutor = (fn: RepairWorkspaceWorkerExecutor | undefined) => {
  testWorkerExecutor = fn;
};
export const setRepairWorkspaceSourceRepoResolver = (
  fn: ((project: string, machine: string) => Promise<string>) | undefined,
) => {
  testSourceRepoResolver = fn;
};
export const setRepairNativeRouter = (fn: RepairNativeRouter | undefined) => {
  nativeRouterOverride = fn;
};
export const setRepairPollIntervalMs = (ms: number | undefined) => {
  pollIntervalOverrideMs = ms;
};
const activeNativeRouter = (): RepairNativeRouter => nativeRouterOverride ?? routeNativeExecution;

function assertCurrentGeneration(runId: string, generation: number): Run {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  if ((run.engineState?.generation ?? 0) !== generation)
    throw new Error('Off-slot PR repair generation superseded');
  return run;
}

function resolveMonitorAndRepair(
  run: Run,
  monitoring: PRMonitoringService,
): { monitor: PRMonitor; repair?: PRMonitorRepair } {
  const sourceId = run.prWork?.sourceId;
  if (!sourceId) throw new Error('Off-slot PR repair run is missing monitor sourceId');
  const monitor = monitoring.store.snapshot().monitors.find((entry) => entry.id === sourceId);
  if (!monitor) throw new Error(`PR monitor not found for off-slot repair: ${sourceId}`);
  const repair = monitor.repairs?.find(
    (entry) => `repair:${entry.id}` === run.prWork?.id || entry.runId === run.id,
  );
  return { monitor, repair };
}

function readStepState(run: Run): RepairWorkspaceStepState {
  const f = run.steps.find((step) => step.name === PipelineSteps.FIND_SLOT)?.outputs;
  const w = run.steps.find((step) => step.name === PipelineSteps.WRITE_TASK)?.outputs;
  const d = run.steps.find((step) => step.name === PipelineSteps.DISPATCH)?.outputs;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const workspaceId = str(f?.workspaceId),
    checkoutPath = str(f?.checkoutPath),
    headBranch = str(f?.headBranch),
    expectedRemoteHeadSha = str(f?.expectedRemoteHeadSha),
    machine = str(f?.machine);
  if (!workspaceId || !checkoutPath || !headBranch || !expectedRemoteHeadSha || !machine)
    throw new Error('Off-slot repair workspace metadata is missing from FIND_SLOT step');
  return {
    workspaceId,
    checkoutPath,
    headBranch,
    expectedRemoteHeadSha,
    tier: f?.tier === 'tier-b' ? 'tier-b' : 'tier-a',
    machine,
    remoteName: str(f?.remoteName) ?? 'origin',
    taskFile: str(w?.taskFile) ?? run.taskFile ?? undefined,
    sessionId: str(d?.sessionId),
    sessionGeneration: str(d?.sessionGeneration),
    commandId: str(d?.commandId),
    leaseId: str(d?.leaseId),
    executionNodeId: str(d?.executionNodeId),
  };
}

async function settleWorkspaceIdle(
  monitoring: PRMonitoringService,
  monitor: PRMonitor,
  guardrails?: PRRepairResourceGuardrails,
): Promise<PRRepairWorkspaceSnapshot | undefined> {
  const current = monitoring.store
    .snapshot()
    .monitors.find((entry) => entry.id === monitor.id)?.repairWorkspace;
  if (!current || current.state === 'pruned') return undefined;
  const idle = await markRepairWorktreeIdle({
    snapshot: current,
    idleTtlMs: guardrails?.idleTtlMs,
  });
  await monitoring.setRepairWorkspace(monitor.id, monitor.ownerId, idle, monitor.ownerGeneration);
  return idle;
}

export function buildNativeRepairWorkerLaunch(params: {
  leaseId: string;
  taskDir: string;
  checkoutPath: string;
  effort?: string;
}): NativeWorkerLaunch {
  // Sibling taskDir (read-only) and checkoutPath (writable) satisfy non-empty, non-overlapping roots.
  return decodeNativeWorkerLaunch({
    leaseId: params.leaseId,
    environment: { set: { FARMSLOT_TASK_DIR: params.taskDir }, unset: [] },
    safetyTier: 'sandboxed',
    approvalPolicy: 'never',
    modelQuestions: 'off',
    ...(params.effort ? { effort: params.effort } : {}),
    filesystemPolicy: { readOnlyRoots: [params.taskDir], writableRoots: [params.checkoutPath] },
  });
}

async function launchNativeRepairWorker(
  run: Run,
  monitor: PRMonitor,
  state: RepairWorkspaceStepState,
  prompt: string,
) {
  const executionNodeId = resolveExecutionNodeIdForMachine(state.machine);
  const sessionId = randomUUID();
  const leaseId = randomUUID();
  const taskDir = state.taskFile
    ? path.dirname(state.taskFile)
    : path.join(path.dirname(state.checkoutPath), 'task');
  await mkdir(taskDir, { recursive: true });
  const launch = buildNativeRepairWorkerLaunch({
    leaseId,
    taskDir,
    checkoutPath: state.checkoutPath,
    effort: run.effort ?? undefined,
  });
  const commandId = `repair-dispatch-${run.id}-${run.engineState?.generation ?? 0}`;
  const router = activeNativeRouter();
  const sessionGeneration = await runWithPrincipalOwner(monitor, async () => {
    const ensured = (await router(monitor.ownerId, NATIVE_WORKER_ENSURE, {
      executionNodeId,
      sessionId,
      leaseId,
      runner: run.metrics.runner,
      model: run.metrics.model,
      cwd: state.checkoutPath,
      launch,
    })) as { session?: NativeSessionInfo } | undefined;
    const gen = ensured?.session?.generation;
    if (typeof gen !== 'string' || !gen.trim())
      throw new Error('Native worker ensure did not return a valid session generation');
    await router(monitor.ownerId, NATIVE_WORKER_SEND, {
      executionNodeId,
      sessionId,
      generation: gen,
      leaseId,
      commandId,
      text: prompt,
    });
    return gen;
  });
  return { sessionId, sessionGeneration, commandId, leaseId, executionNodeId };
}

async function interruptNativeRepairWorker(monitor: PRMonitor, state: RepairWorkspaceStepState) {
  if (!state.sessionId || !state.leaseId || !state.executionNodeId || !state.sessionGeneration)
    return;
  try {
    await runWithPrincipalOwner(monitor, () =>
      activeNativeRouter()(monitor.ownerId, NATIVE_WORKER_INTERRUPT, {
        executionNodeId: state.executionNodeId,
        sessionId: state.sessionId,
        generation: state.sessionGeneration,
        leaseId: state.leaseId,
      }),
    );
  } catch (err) {
    console.warn('[pr-repair-pipeline] native worker interrupt failed:', err);
  }
}

async function awaitNativeRepairWorker(
  runId: string,
  generation: number,
  monitor: PRMonitor,
  state: RepairWorkspaceStepState,
): Promise<void> {
  if (!state.sessionId || !state.leaseId || !state.executionNodeId) return;
  if (!state.sessionGeneration || !state.commandId) {
    throw new Error('Off-slot native repair state is missing sessionGeneration or commandId');
  }
  const router = activeNativeRouter();
  const pollMs = pollIntervalOverrideMs ?? 500;
  const deadline = Date.now() + 30 * 60_000;
  for (;;) {
    assertCurrentGeneration(runId, generation);
    const snapshot = (await runWithPrincipalOwner(monitor, () =>
      router(monitor.ownerId, NATIVE_WORKER_READ, {
        executionNodeId: state.executionNodeId,
        sessionId: state.sessionId,
        generation: state.sessionGeneration,
        leaseId: state.leaseId,
      }),
    )) as NativeSessionReadResult;
    const receipt = snapshot.commands?.find((entry) => entry.commandId === state.commandId);
    if (receipt?.outcome === 'completed') return;
    if (
      receipt?.outcome === 'failed' ||
      receipt?.outcome === 'interrupted' ||
      receipt?.outcome === 'cancelled'
    ) {
      throw new Error(
        `Off-slot native repair command ${state.commandId} ended with outcome=${receipt.outcome}`,
      );
    }
    const turnCompleted = Boolean(
      snapshot.events?.some(
        (ev) => ev.commandId === state.commandId && ev.type === 'turn.completed',
      ),
    );
    const sessionState = snapshot.session?.state;
    if (turnCompleted && (sessionState === 'idle' || sessionState === 'closed')) return;
    if (sessionState === 'failed' || sessionState === 'closed') {
      throw new Error(
        `Off-slot native repair worker exited (${sessionState}) before completing command ${state.commandId}`,
      );
    }
    if (Date.now() >= deadline) {
      await interruptNativeRepairWorker(monitor, state);
      throw new Error('Timed out waiting for off-slot native repair turn completion');
    }
    await delay(pollMs);
  }
}

async function runFindSlotStep(
  run: Run,
  monitoring: PRMonitoringService,
  monitor: PRMonitor,
  repair: PRMonitorRepair | undefined,
  machine: string,
  projectConfig: Awaited<ReturnType<typeof loadProjectConfig>>,
) {
  await assertGatewayLocalRepairMachine(machine);
  const tier = repair ? resolveRepairTier(repair) : 'tier-a';
  if (tier === 'tier-c')
    throw new Error('Tier C repair requires a full slot and cannot run off-slot');
  const headBranch = monitor.observation?.repairAccess?.headBranch;
  if (!headBranch) throw new Error('PR head branch must be known before off-slot repair');
  const expectedRemoteHeadSha = run.prWork?.headSha || monitor.observation?.headSha;
  if (!expectedRemoteHeadSha) throw new Error('PR expected remote head SHA must be known');
  const { repoPath, skipFetch } = await resolveLocalRepairSourceRepo(
    run.project,
    machine,
    projectConfig?.repoUrl ?? '',
    testSourceRepoResolver,
  );
  const snapshot = await materializeRepairWorktree({
    rootDir: monitoring.repairWorkspacesRoot,
    repoPath,
    monitorId: monitor.id,
    machine,
    tier,
    headBranch,
    headSha: expectedRemoteHeadSha,
    skipFetch,
    admission: {
      activeLightRepairs: countActiveLightRepairsOnMachine(machine, run.id),
      guardrails: projectConfig?.prRepair,
      pressure: resolvePressureForMachine(machine),
    },
  });
  await monitoring.setRepairWorkspace(
    monitor.id,
    monitor.ownerId,
    snapshot,
    monitor.ownerGeneration,
  );
  if (repair) {
    await runWithPrincipalOwner(monitor, () =>
      monitoring.store.updateRepair(monitor.id, monitor.ownerId, repair.id, {
        workspaceId: snapshot.workspaceId,
      }),
    );
  }
  return {
    inputs: { machine, headBranch, expectedRemoteHeadSha, tier },
    outputs: {
      workspaceId: snapshot.workspaceId,
      checkoutPath: snapshot.checkoutPath,
      headBranch: snapshot.headBranch,
      expectedRemoteHeadSha,
      tier,
      machine,
      remoteName: 'origin',
      slotId: null,
    },
  };
}

async function runWriteTaskStep(
  run: Run,
  monitor: PRMonitor,
  emit: (event: string, payload: unknown) => void,
) {
  const state = readStepState(run);
  const prompt =
    run.engineState?.interactiveDev?.initialContext?.trim() ||
    buildTierRepairInstructions(monitor, run.prWork?.incidentIds ?? [], state.tier);
  const taskDir = path.join(path.dirname(state.checkoutPath), 'task');
  await mkdir(taskDir, { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  await writeFile(taskFile, `${prompt}\n`, 'utf8');
  await persistRunNow(updateRun(run.id, { taskFile }), 'off-slot repair task file');
  emit(Events.RUN_UPDATED, { run: getRun(run.id) });
  return { outputs: { taskFile, tier: state.tier, checkoutPath: state.checkoutPath } };
}

async function runDispatchStep(
  run: Run,
  monitoring: PRMonitoringService,
  monitor: PRMonitor,
  projectConfig: Awaited<ReturnType<typeof loadProjectConfig>>,
) {
  const state = readStepState(run);
  const prompt =
    run.engineState?.interactiveDev?.initialContext?.trim() ||
    buildTierRepairInstructions(monitor, run.prWork?.incidentIds ?? [], state.tier);
  try {
    if (testWorkerExecutor) {
      const result = await testWorkerExecutor({
        run,
        monitor,
        checkoutPath: state.checkoutPath,
        taskFile: state.taskFile ?? path.join(path.dirname(state.checkoutPath), 'task', 'TASK.md'),
        headBranch: state.headBranch,
        expectedRemoteHeadSha: state.expectedRemoteHeadSha,
        tier: state.tier,
        machine: state.machine,
      });
      return {
        outputs: {
          slotId: null,
          transport: 'off-slot-repair',
          checkoutPath: state.checkoutPath,
          workerCompleted: true,
          ...(result.summary ? { summary: result.summary } : {}),
        },
      };
    }
    const launched = await launchNativeRepairWorker(run, monitor, state, prompt);
    return {
      outputs: { slotId: null, transport: 'native', checkoutPath: state.checkoutPath, ...launched },
    };
  } catch (error) {
    await settleWorkspaceIdle(monitoring, monitor, projectConfig?.prRepair);
    throw error;
  }
}

/** Execute a pipeline step for an off-slot `pr-complete` repair run without allocating a device slot. */
export async function executeRepairWorkspaceStep(
  runId: string,
  step: string,
  generation: number,
  emit: (event: string, payload: unknown) => void,
): Promise<{ inputs?: Record<string, unknown>; outputs?: Record<string, unknown> }> {
  const run = assertCurrentGeneration(runId, generation);
  const monitoring = getActivePRMonitoringService();
  if (!monitoring) throw new Error('PR monitoring service is not initialized for off-slot repair');
  const { monitor, repair } = resolveMonitorAndRepair(run, monitoring);
  const projectConfig = await loadProjectConfig(run.project);
  const machine = run.reviewWorkspaceTarget?.machine;
  if (!machine) throw new Error('Off-slot repair run is missing reviewWorkspaceTarget.machine');
  switch (step) {
    case PipelineSteps.FIND_SLOT:
      return runFindSlotStep(run, monitoring, monitor, repair, machine, projectConfig);
    case PipelineSteps.WRITE_TASK:
      return runWriteTaskStep(run, monitor, emit);
    case PipelineSteps.PREPARE:
      return {
        outputs: { skipped: true, reason: 'off-slot-repair-workspace', appPrepared: false },
      };
    case PipelineSteps.DISPATCH:
      return runDispatchStep(run, monitoring, monitor, projectConfig);
    case PipelineSteps.MONITOR: {
      const state = readStepState(run);
      try {
        await awaitNativeRepairWorker(runId, generation, monitor, state);
        const pushResult = await commitAndPushRepairChanges({ monitor, ...state });
        return {
          outputs: {
            slotId: null,
            checkoutPath: state.checkoutPath,
            headSha: pushResult.headSha,
            committedByPipeline: pushResult.committed,
            ...(pushResult.pushedSha ? { pushedSha: pushResult.pushedSha } : {}),
            ...(pushResult.porcelainFlag ? { porcelainFlag: pushResult.porcelainFlag } : {}),
            offSlotRepair: true,
          },
        };
      } finally {
        await settleWorkspaceIdle(monitoring, monitor, projectConfig?.prRepair);
      }
    }
    case PipelineSteps.COMPLETE:
    case PipelineSteps.FINALIZE:
      await settleWorkspaceIdle(monitoring, monitor, projectConfig?.prRepair);
      return { outputs: { slotId: null, offSlotRepair: true } };
    case PipelineSteps.CI_WATCH:
      return { outputs: { skipped: true, reason: 'monitored-by-zero-slot-pr-watch' } };
    default:
      return { outputs: { skipped: true, reason: `off-slot-repair-noop:${step}` } };
  }
}
