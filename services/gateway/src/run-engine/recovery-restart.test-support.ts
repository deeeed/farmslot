// Harness for a restart that interrupts DISPATCH: collaborators for the real `recoverActiveRuns`.
import assert from 'node:assert/strict';

import { type AgentContext, Events, FLOW_STEPS, type Run, type RunStep } from '@farmslot/protocol';

import type { RunRecoveryCollaborators } from './recovery.js';
import { makeRun } from './test-fixtures.js';
import { WORKER_LEFT_RUNNING_DECISION } from './worker-left-running.js';

const DISPATCH_STARTED_AT = '2026-11-02T14:03:50.687Z';
export const PROMPT_SENT_AT = '2026-11-02T14:03:52.000Z';
export const OLDER_ATTEMPT_AT = '2026-11-02T13:00:00.000Z';

export type RunEngineFlags = NonNullable<NonNullable<Run['engineState']>['flags']>;

export const unexpected = (): never => {
  throw new Error('unexpected recovery call');
};

interface Restart {
  run: Run;
  started: string[];
  slotWrites: Array<Record<string, unknown>>;
  broadcasts: string[];
}

interface RestartOptions {
  workerAlive?: boolean;
  /** What the slot row says. A fleet refresh rewrites a dispatching slot's agent to idle. */
  slotAgent?: string;
  slotOwned?: boolean;
  /** Stands in for real reconciliation, which probes the pane. */
  reconcile?: (run: Run) => Promise<void>;
  promptAccepted?: boolean;
}

export function restartAt(
  run: Run,
  {
    workerAlive = true,
    slotAgent = 'idle',
    slotOwned = true,
    reconcile,
    promptAccepted = false,
  }: RestartOptions = {},
): { restart: Restart; deps: RunRecoveryCollaborators } {
  const restart: Restart = { run, started: [], slotWrites: [], broadcasts: [] };
  const deps: RunRecoveryCollaborators = {
    listRuns: () => ({ runs: [run] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: run.slotId!, lifecycle: 'busy', phase: 'dispatching', agent: slotAgent }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async () => null,
    getRun: () => run,
    updateRun: (_runId: string, fields: Partial<Run>) => Object.assign(run, fields),
    stopRunOwnedWorkers: unexpected,
    updateRunStep: (_runId: string, name: string, fields: Partial<RunStep>) =>
      Object.assign(run.steps.find((step) => step.name === name)!, fields),
    broadcast: (event: string) => restart.broadcasts.push(event),
    copyWorkerArtifacts: unexpected,
    readReviewArtifacts: unexpected,
    loadProjectVarsOrNull: unexpected,
    retainedRunArtifactManifest: unexpected,
    readTaskArtifactText: unexpected,
    setPrHealthOverlay: unexpected,
    buildCIWatchChainedRunParams: unexpected,
    createRun: unexpected,
    applyChainedRunEngineFlags: unexpected,
    startRun: async (runId: string) => {
      restart.started.push(runId);
    },
    reconstructStepOutputs: unexpected,
    loadSlotVars: unexpected,
    getProjectFieldRaw: unexpected,
    expandTemplate: unexpected,
    clearStalePrepareProcess: unexpected,
    expandHook: unexpected,
    execOnSlot: unexpected,
    getProjectField: unexpected,
    setRunFlags: unexpected,
    resetSlot: unexpected,
    retryOccupiedRunSlot: unexpected,
    resumeInterruptedRecovery: unexpected,
    resetSlotIf: unexpected,
    updateSlotStatusIf: async (_slotId, predicate, fields) => {
      if (!predicate({ current_run_id: slotOwned ? run.id : 'another-run' })) return false;
      restart.slotWrites.push(fields);
      return true;
    },
    quarantineLeakedRun: async () => {},
    // The real reconciliation probes the pane: live promotes a launching worker, dead blocks it.
    reconcileRunAgentRuntime:
      reconcile ??
      (async (current) => {
        for (const context of current.agentContexts ?? [])
          context.status = workerAlive ? 'working' : 'blocked';
      }),
    dispatchPromptAccepted: async () => promptAccepted,
    absentExecutionNode: async () => null,
    waitForExecutionNode: unexpected,
    resumeStaleReceiptHold: unexpected,
    rearmHandoffAutoRecovery: unexpected,
    rearmPublicationReviewRecovery: unexpected,
    recoverInflightPublicationReviews: unexpected,
    replayHumanGate: unexpected,
    resumeHeldPublicationGate: unexpected,
  };
  return { restart, deps };
}

export function dispatchingRun(
  runner: string,
  promptDeliveryStartedAt?: string,
  { verifiedAt, flags }: { verifiedAt?: string; flags?: RunEngineFlags } = {},
): Run {
  const steps = FLOW_STEPS['fix-bug'];
  const worker: AgentContext = {
    id: 'fix-bug',
    role: 'fix-bug',
    label: 'Worker',
    status: 'launching',
    slotId: 'ri-pipe-2',
    runId: 'run-f331',
    runner,
    ...(promptDeliveryStartedAt ? { promptDeliveryStartedAt } : {}),
  };
  const run = makeRun({
    id: 'run-f331',
    flowType: 'fix-bug',
    lane: 'production',
    status: 'dispatching',
    slotId: 'ri-pipe-2',
    taskFile: '/projects/ri-pipe/tasks/f331/TASK.md',
    ...(flags ? { engineState: { flags } } : {}),
    steps: steps.map((name, index) => {
      if (name === 'dispatch')
        return {
          name,
          status: 'running',
          startedAt: DISPATCH_STARTED_AT,
          ...(verifiedAt ? { outputs: { promptDeliveryVerifiedAt: verifiedAt } } : {}),
        };
      return { name, status: index < steps.indexOf('dispatch') ? 'done' : 'pending' };
    }),
  });
  return { ...run, agentContexts: [worker] };
}

export const stepStatus = (run: Run, name: string) =>
  run.steps.find((step) => step.name === name)?.status;
export const dispatchStep = (run: Run) => run.steps.find((step) => step.name === 'dispatch');
export const openCard = (run: Run) =>
  run.decisions.find((decision) => !decision.resolvedAt)?.type === WORKER_LEFT_RUNNING_DECISION
    ? run.decisions.find((decision) => !decision.resolvedAt)
    : undefined;

export function assertAdopted(restart: Restart, label?: string) {
  assert.equal(stepStatus(restart.run, 'dispatch'), 'done', label);
  assert.equal(stepStatus(restart.run, 'monitor'), 'running', label);
  assert.equal(restart.run.status, 'monitoring', label);
  assert.equal(restart.run.activeTaskFile, restart.run.taskFile, label);
  assert.deepEqual(restart.started, [restart.run.id], `${label}: the engine resumes past DISPATCH`);
}

export function assertHeldOnCard(restart: Restart, label?: string) {
  const dispatch = dispatchStep(restart.run);
  assert.equal(dispatch?.status, 'failed', label);
  assert.equal(restart.run.status, 'blocked', label);
  assert.equal(openCard(restart.run)?.context?.step, 'dispatch', label);
  assert.deepEqual(openCard(restart.run)?.context?.agents, ['fix-bug'], label);
  assert.equal(restart.run.error, dispatch?.detail, label);
  assert.equal(stepStatus(restart.run, 'monitor'), 'pending', label);
  assert.ok(restart.broadcasts.includes(Events.RUN_DECISION_NEW), label);
  assert.deepEqual(restart.started, [], `${label}: the engine must not re-enter`);
  assert.deepEqual(restart.slotWrites, [], label);
}
