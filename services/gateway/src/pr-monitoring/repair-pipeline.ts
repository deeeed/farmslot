import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STATE,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import {
  Events,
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

import { loadSlotVars } from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { loadFleetStatus, loadProjectConfig } from '../fleet/state.js';
import { readLocalCommand } from '../host-services/read-command.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { runWithPrincipalOwner } from '../security/work-originator.js';

import { ghCliEnvForAccount, resolvePRSourceAccount } from './github-account.js';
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
  markRepairWorktreeIdle,
  materializeRepairWorktree,
  pushDetachedRepairHead,
} from './repair-workspace.js';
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
  leaseId?: string;
  executionNodeId?: string;
}

let testWorkerExecutor: RepairWorkspaceWorkerExecutor | undefined;
let testSourceRepoResolver: ((project: string, machine: string) => Promise<string>) | undefined;

export function setRepairWorkspaceWorkerExecutor(
  executor: RepairWorkspaceWorkerExecutor | undefined,
): void {
  testWorkerExecutor = executor;
}

export function setRepairWorkspaceSourceRepoResolver(
  resolver: ((project: string, machine: string) => Promise<string>) | undefined,
): void {
  testSourceRepoResolver = resolver;
}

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
  const findOut = run.steps.find((step) => step.name === PipelineSteps.FIND_SLOT)?.outputs;
  const writeOut = run.steps.find((step) => step.name === PipelineSteps.WRITE_TASK)?.outputs;
  const dispatchOut = run.steps.find((step) => step.name === PipelineSteps.DISPATCH)?.outputs;
  if (
    !findOut ||
    typeof findOut.workspaceId !== 'string' ||
    typeof findOut.checkoutPath !== 'string' ||
    typeof findOut.headBranch !== 'string' ||
    typeof findOut.expectedRemoteHeadSha !== 'string' ||
    typeof findOut.machine !== 'string'
  ) {
    throw new Error('Off-slot repair workspace metadata is missing from FIND_SLOT step');
  }
  return {
    workspaceId: findOut.workspaceId,
    checkoutPath: findOut.checkoutPath,
    headBranch: findOut.headBranch,
    expectedRemoteHeadSha: findOut.expectedRemoteHeadSha,
    tier: findOut.tier === 'tier-b' ? 'tier-b' : 'tier-a',
    machine: findOut.machine,
    remoteName: typeof findOut.remoteName === 'string' ? findOut.remoteName : 'origin',
    taskFile:
      typeof writeOut?.taskFile === 'string' ? writeOut.taskFile : (run.taskFile ?? undefined),
    sessionId: typeof dispatchOut?.sessionId === 'string' ? dispatchOut.sessionId : undefined,
    leaseId: typeof dispatchOut?.leaseId === 'string' ? dispatchOut.leaseId : undefined,
    executionNodeId:
      typeof dispatchOut?.executionNodeId === 'string' ? dispatchOut.executionNodeId : undefined,
  };
}

async function resolveSourceRepoPath(
  project: string,
  machine: string,
  repoUrl: string,
): Promise<{ repoPath: string; skipFetch: boolean }> {
  if (testSourceRepoResolver)
    return { repoPath: await testSourceRepoResolver(project, machine), skipFetch: false };
  if (repoUrl && existsSync(repoUrl)) return { repoPath: repoUrl, skipFetch: true };
  const fleet = await loadFleetStatus();
  const projectSlot = fleet.slots.find(
    (slot) => slot.project === project && slot.machine === machine && slot.enabled !== false,
  );
  if (projectSlot) {
    const vars = await loadSlotVars(projectSlot.slot);
    if (vars.remoteRepo && existsSync(vars.remoteRepo))
      return { repoPath: vars.remoteRepo, skipFetch: false };
  }
  throw new Error(
    `No local git object store available for project "${project}" on machine "${machine}"`,
  );
}

async function readGitValue(cwd: string, args: string[]): Promise<string> {
  const cmd = ['git', '-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args]
    .map(shellQuote)
    .join(' ');
  const res = await readLocalCommand(cmd, { cwd, timeout: 30_000 });
  if (res.exitCode !== 0)
    throw new Error(res.stderr.trim() || res.stdout.trim() || `git ${args[0]} failed`);
  return res.stdout.trim();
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

async function launchNativeRepairWorker(
  run: Run,
  monitor: PRMonitor,
  state: RepairWorkspaceStepState,
  prompt: string,
): Promise<{ sessionId: string; leaseId: string; executionNodeId: string }> {
  const executionNodeId = resolveExecutionNodeIdForMachine(state.machine);
  const sessionId = `pr-repair-${run.id}`;
  const leaseId = randomUUID();
  const wrapperDir = path.dirname(state.checkoutPath);
  const launch: NativeWorkerLaunch = {
    leaseId,
    environment: { set: { FARMSLOT_TASK_DIR: wrapperDir }, unset: [] },
    safetyTier: 'sandboxed',
    ...(run.effort ? { effort: run.effort } : {}),
    filesystemPolicy: { readOnlyRoots: [], writableRoots: [state.checkoutPath, wrapperDir] },
  };
  await runWithPrincipalOwner(monitor, async () => {
    await routeNativeExecution(monitor.ownerId, NATIVE_WORKER_ENSURE, {
      executionNodeId,
      sessionId,
      leaseId,
      runner: run.metrics.runner,
      model: run.metrics.model,
      cwd: state.checkoutPath,
      launch,
    });
    await routeNativeExecution(monitor.ownerId, NATIVE_WORKER_SEND, {
      executionNodeId,
      sessionId,
      leaseId,
      commandId: `repair-dispatch-${run.id}-${run.engineState?.generation ?? 0}`,
      text: prompt,
    });
  });
  return { sessionId, leaseId, executionNodeId };
}

async function awaitNativeRepairWorker(
  runId: string,
  generation: number,
  monitor: PRMonitor,
  state: RepairWorkspaceStepState,
): Promise<void> {
  if (!state.sessionId || !state.leaseId || !state.executionNodeId) return;
  const deadline = Date.now() + 30 * 60_000;
  for (;;) {
    assertCurrentGeneration(runId, generation);
    const snapshot = (await runWithPrincipalOwner(monitor, () =>
      routeNativeExecution(monitor.ownerId, NATIVE_WORKER_READ, {
        executionNodeId: state.executionNodeId,
        sessionId: state.sessionId,
        leaseId: state.leaseId,
      }),
    )) as NativeSessionReadResult;
    const sessionState = snapshot.session?.state;
    if (sessionState === 'idle' || sessionState === 'closed') return;
    if (sessionState === 'failed') {
      const info = (await runWithPrincipalOwner(monitor, () =>
        routeNativeExecution(monitor.ownerId, NATIVE_WORKER_STATE, {
          executionNodeId: state.executionNodeId,
          sessionId: state.sessionId,
          leaseId: state.leaseId,
        }),
      )) as { error?: string };
      throw new Error(info?.error || 'Off-slot native repair worker failed');
    }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for off-slot native repair');
    await delay(1000);
  }
}

async function pushIfHeadAdvanced(
  monitor: PRMonitor,
  state: RepairWorkspaceStepState,
): Promise<{ headSha: string; pushedSha?: string }> {
  const headSha = await readGitValue(state.checkoutPath, ['rev-parse', 'HEAD']);
  if (headSha === state.expectedRemoteHeadSha) return { headSha };
  const remoteUrl = await readGitValue(state.checkoutPath, ['remote', 'get-url', state.remoteName]);
  let env: Record<string, string> | undefined;
  let credentialToken: string | undefined;
  if (/^https?:\/\//i.test(remoteUrl)) {
    const binding = await runWithPrincipalOwner(monitor, () =>
      resolvePRSourceAccount(monitor.config.account, monitor.ownerId),
    );
    env = Object.fromEntries(
      Object.entries(ghCliEnvForAccount(process.env, binding)).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    credentialToken = binding.token;
  }
  const pushed = await pushDetachedRepairHead({
    checkoutPath: state.checkoutPath,
    headBranch: state.headBranch,
    expectedRemoteHeadSha: state.expectedRemoteHeadSha,
    remoteName: state.remoteName,
    env,
    credentialToken,
  });
  return { headSha, pushedSha: pushed.pushedSha };
}

async function runFindSlotStep(
  run: Run,
  monitoring: PRMonitoringService,
  monitor: PRMonitor,
  repair: PRMonitorRepair | undefined,
  machine: string,
  projectConfig: Awaited<ReturnType<typeof loadProjectConfig>>,
) {
  const tier = repair ? resolveRepairTier(repair) : 'tier-a';
  if (tier === 'tier-c')
    throw new Error('Tier C repair requires a full slot and cannot run off-slot');
  const headBranch = monitor.observation?.repairAccess?.headBranch;
  if (!headBranch) throw new Error('PR head branch must be known before off-slot repair');
  const expectedRemoteHeadSha = run.prWork?.headSha || monitor.observation?.headSha;
  if (!expectedRemoteHeadSha) throw new Error('PR expected remote head SHA must be known');
  const { repoPath, skipFetch } = await resolveSourceRepoPath(
    run.project,
    machine,
    projectConfig?.repoUrl ?? '',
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
        taskFile: state.taskFile ?? path.join(path.dirname(state.checkoutPath), 'TASK.md'),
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

/**
 * Execute a pipeline step for an off-slot `pr-complete` repair run without allocating a device slot.
 */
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
    case PipelineSteps.WRITE_TASK: {
      const state = readStepState(run);
      const prompt =
        run.engineState?.interactiveDev?.initialContext?.trim() ||
        buildTierRepairInstructions(monitor, run.prWork?.incidentIds ?? [], state.tier);
      const taskFile = path.join(path.dirname(state.checkoutPath), 'TASK.md');
      await writeFile(taskFile, `${prompt}\n`, 'utf8');
      await persistRunNow(updateRun(runId, { taskFile }), 'off-slot repair task file');
      emit(Events.RUN_UPDATED, { run: getRun(runId) });
      return { outputs: { taskFile, tier: state.tier, checkoutPath: state.checkoutPath } };
    }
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
        const pushResult = await pushIfHeadAdvanced(monitor, state);
        return {
          outputs: {
            slotId: null,
            checkoutPath: state.checkoutPath,
            headSha: pushResult.headSha,
            ...(pushResult.pushedSha ? { pushedSha: pushResult.pushedSha } : {}),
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
