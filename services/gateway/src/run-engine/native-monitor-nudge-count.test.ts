import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import { NATIVE_WORKER_SEND } from '@farmslot/agent-runtime/native';
import { NATIVE_SESSION_COMMAND_STATUS } from '@farmslot/agent-runtime/native/service';
import {
  Events,
  type MonitorViolation,
  type NativeCommandReceipt,
  type NativeSessionReadResult,
  type NativeSessionSendResult,
} from '@farmslot/protocol';

const SLOT = 'nudge-count-slot';
const OWNER = 'fixture-service';
const root = mkdtempSync(path.join(os.tmpdir(), 'native-nudge-count-'));
const statusFile = path.join(root, 'farm-status.json');
// The root markers a FARMSLOT_ROOT must carry; nothing here reads them.
for (const directory of ['scripts', 'services/gateway', 'runs'])
  mkdirSync(path.join(root, directory), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Private nudge count fixture\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
process.env.FARMSLOT_ROOT = root;
process.env.FARMSLOT_TEST_STATUS_FILE = statusFile;
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = OWNER;
after(() => rmSync(root, { recursive: true, force: true }));

const { privatePool } = await import('../core/private-pool.test-support.js');

// Only the execution host is replaced. Its replies use the shapes the native manager returns; the
// run store, worker control, monitor nudge and eval package code are the production modules.
let snapshot: NativeSessionReadResult;
let reply: Omit<NativeSessionSendResult, 'commandId'>;
let sent: string[] = [];
let sendError: Error | undefined;
let status: 'held' | 'absent' | 'unreachable' = 'absent';
/** The host's own record of a command it took before the reply failed. */
const receipt = (commandId: string): NativeCommandReceipt => ({
  commandId,
  generation: binding.generation,
  state: 'unknown',
  submitted: true,
  accepted: false,
});
const node = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (_owner: string, method: string, params: { commandId: string }) => {
      if (method === NATIVE_SESSION_COMMAND_STATUS) {
        if (status === 'unreachable') throw new Error('execution node disconnected');
        const held = status === 'held' && sent.includes(params.commandId);
        return {
          session: snapshot.session,
          ...(held ? { receipt: receipt(params.commandId) } : {}),
        };
      }
      if (method !== NATIVE_WORKER_SEND) return snapshot;
      sent.push(params.commandId);
      if (sendError) throw sendError;
      return { commandId: params.commandId, ...reply };
    },
  },
});

const { freezeEvalFirstOutputPackage, finalizeEvalResultPackageForRun } =
  await import('../evals/package-store.js');
const { firstOutputFixture } = await import('../evals/first-output.test-support.js');
const { createRun, getRun, runsDirectory, updateRun, updateRunStep } =
  await import('../runs/store.js');
const { getRecentEvents } = await import('../chat/copilot-observer.js');
const { updateMachineMetrics } = await import('../fleet/node-health.js');
const { loadFleetStatus } = await import('../fleet/state.js');
const { updateSlotStatus } = await import('../core/index.js');
const { resolveMonitorConfig } = await import('./run-monitor/config.js');
const { createMonitorLoopContext } = await import('./run-monitor/loop-context.js');
const { handleSingleViolation } = await import('./run-monitor/loop-handlers.js');
const { buildInitialMonitorState } = await import('./run-monitor/state-persistence.js');
const { NodeRequestNotAcceptedError } = await import('../fleet/node-transport-errors.js');
const { sendNudge } = await import('./run-monitor/nudges.js');
const { initRunMonitor } = await import('./run-monitor/runtime.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');

let broadcasts: unknown[] = [];
initRunMonitor((event, payload) => {
  // The store mutates runs in place, so keep the payload as it was when sent.
  if (event === Events.RUN_UPDATED) broadcasts.push(structuredClone(payload));
});

const binding = {
  sessionId: 'session-1',
  generation: 'generation-1',
  leaseId: 'lease-1',
  commandId: 'launch-1',
  ownerPrincipalId: OWNER,
  executionNodeId: 'local',
};

function workerSnapshot(state: 'idle' | 'running'): NativeSessionReadResult {
  return {
    session: {
      id: binding.sessionId,
      generation: binding.generation,
      workerLeaseId: binding.leaseId,
      ownerPrincipalId: OWNER,
      executionNodeId: 'local',
      runner: 'claude',
      nativeSessionId: 'conversation-1',
      accountContextId: 'account-1',
      cwd: root,
      executable: 'claude',
      version: '1.0.0',
      mode: 'default',
      accountMode: 'native',
      state,
      hostPid: process.pid,
      processStopped: false,
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events: [],
    pendingRequests: [],
    commands: [],
    cursor: 0,
    hasMore: false,
  };
}

function monitoredRun(t: test.TestContext) {
  sent = [];
  broadcasts = [];
  sendError = undefined;
  status = 'absent';
  const run = createRun(
    {
      project: 'nudge-count',
      flowType: 'fix-bug',
      mode: 'autonomous',
      ticketOrPr: 'ISSUE-209',
      transport: 'native',
      runner: 'claude',
    },
    { nativeOwnerPrincipalId: OWNER },
  );
  t.after(async () => {
    // The store keeps a run until its native session is recorded as closed and released.
    const closedAt = new Date().toISOString();
    updateRun(run.id, {
      agentContexts: getRun(run.id)!.agentContexts!.map((context) => ({
        ...context,
        nativeSession: { ...binding, closedAt, releasedAt: closedAt },
      })),
    });
    await deleteTestRunIfPresent(run.id);
  });
  writeFileSync(
    statusFile,
    JSON.stringify({ slots: [{ slot: SLOT, current_run_id: run.id, phase: 'active' }] }),
  );
  updateRun(run.id, {
    status: 'monitoring',
    slotId: SLOT,
    agentContexts: [
      {
        id: 'worker',
        role: 'primary',
        label: 'Worker',
        runner: 'claude',
        status: 'working',
        runId: run.id,
        slotId: SLOT,
        nativeSession: binding,
      },
    ],
  });
  return run.id;
}

const stuck = (): MonitorViolation => ({
  slotId: SLOT,
  type: 'stuck',
  message: 'No progress',
  nudgeSent: null,
  timestamp: new Date().toISOString(),
});
const nudge = (runId: string, violation: MonitorViolation) =>
  sendNudge(runId, SLOT, violation, 'primary', 'worker');
const persistedNudgeCount = async (runId: string): Promise<number> =>
  JSON.parse(await readFile(path.join(runsDirectory(), `${runId}.json`), 'utf8')).metrics
    .nudgeCount;

/** The package a blind trial with this run's metrics freezes and finalizes. */
async function eligibility(runId: string) {
  const dir = mkdtempSync(path.join(root, 'eval-'));
  const run = await firstOutputFixture(dir, structuredClone(getRun(runId)!));
  await freezeEvalFirstOutputPackage(run, {});
  run.steps = [
    { name: 'review', status: 'done', outputs: { skipped: true, reason: 'disabled-for-project' } },
  ];
  return (await finalizeEvalResultPackageForRun(run))?.comparisonEligibility;
}

for (const [outcome, hostReply] of [
  ['queued', { queued: true, state: 'pending', submitted: false, accepted: false }],
  ['attempted', { state: 'unknown', submitted: true, accepted: false }],
  ['confirmed', { state: 'accepted', submitted: true, accepted: true }],
] as const)
  test(`native monitor nudge with a ${outcome} receipt is counted, persisted and disqualifies the trial`, async (t) => {
    const runId = monitoredRun(t);
    snapshot = workerSnapshot('idle');
    reply = hostReply;
    const violation = stuck();
    assert.equal(await nudge(runId, violation), true);
    assert.equal(sent.length, 1);
    assert.equal(getRun(runId)?.metrics.nudgeCount, 1);
    assert.equal(await persistedNudgeCount(runId), 1);
    assert.ok(violation.nudgeSent);
    assert.deepEqual(broadcasts, [{ run: getRun(runId) }]);
    const result = await eligibility(runId);
    assert.equal(result?.status, 'invalid');
    assert.match(result?.reason ?? '', /nudged the worker/);

    // While the worker runs that turn, the next poll neither sends nor counts again.
    snapshot = workerSnapshot('running');
    assert.equal(await nudge(runId, stuck()), false);
    assert.equal(sent.length, 1);
    assert.equal(getRun(runId)?.metrics.nudgeCount, 1);
  });

const lostReply = new Error('Node reply timed out');
const refusal = new NodeRequestNotAcceptedError('local');
// The session read lists only recent receipts, so these snapshots never show the command.
for (const [name, error, hostStatus, counted] of [
  ['the host holds is counted without waiting for a retry', lostReply, 'held', 1],
  ['the host cannot be asked about is counted', lostReply, 'unreachable', 1],
  ['the host does not hold is not counted', lostReply, 'absent', 0],
  ['the node refused is not counted, even when it cannot be asked', refusal, 'unreachable', 0],
] as const)
  test(`a nudge with a failed send that ${name}`, async (t) => {
    const runId = monitoredRun(t);
    snapshot = workerSnapshot('idle');
    sendError = error;
    status = hostStatus;
    assert.equal(await nudge(runId, stuck()), counted === 1);
    assert.equal(sent.length, 1);
    assert.equal(getRun(runId)?.metrics.nudgeCount, counted);
    assert.equal(broadcasts.length, counted);
    assert.equal((await eligibility(runId))?.status, counted ? 'invalid' : 'eligible');
  });

test('continuing after max_nudges sends a new command and keeps the trial disqualified', async (t) => {
  const runId = monitoredRun(t);
  snapshot = workerSnapshot('idle');
  reply = { state: 'accepted', submitted: true, accepted: true };
  assert.equal(await nudge(runId, stuck()), true);
  // What the monitor records when the operator continues: the card, then the count reset to 0.
  const at = new Date().toISOString();
  updateRun(runId, {
    metrics: { ...getRun(runId)!.metrics, nudgeCount: 0 },
    decisions: [
      {
        id: 'max-nudges',
        type: 'monitor_max_nudges',
        title: 'Max nudges',
        description: 'Worker exceeded nudges',
        actions: [],
        createdAt: at,
        resolvedAt: at,
        resolvedAction: 'continue',
      },
    ],
  });
  assert.equal((await eligibility(runId))?.status, 'invalid');
  snapshot = {
    ...workerSnapshot('idle'),
    commands: [{ ...receipt(sent[0]!), state: 'completed', accepted: true }],
  };
  assert.equal(await nudge(runId, stuck()), true);
  assert.equal(new Set(sent).size, 2);
  assert.equal(getRun(runId)?.metrics.nudgeCount, 1);
});

test('a native nudge that was not attempted is not counted and leaves the trial eligible', async (t) => {
  const runId = monitoredRun(t);
  snapshot = workerSnapshot('running');
  const violation = stuck();
  assert.equal(await nudge(runId, violation), false);
  assert.equal(sent.length, 0);
  assert.equal(getRun(runId)?.metrics.nudgeCount, 0);
  assert.equal(violation.nudgeSent, null);
  assert.deepEqual(broadcasts, []);
  assert.equal((await eligibility(runId))?.status, 'eligible');
});

test('a host without outbound network holds stuck nudges, even past the budget, until it recovers', async (t) => {
  const runId = monitoredRun(t);
  updateRunStep(runId, 'monitor', { status: 'running' });
  writeFileSync(
    statusFile,
    JSON.stringify({ slots: [{ slot: SLOT, machine: 'nudge-host', current_run_id: runId }] }),
  );
  writeFileSync(
    path.join(privatePool, 'nudge-host.json'),
    JSON.stringify({
      ...{ machine: 'nudge-host', host: 'localhost', project: 'demo', platform: 'cli' },
      slots: [{ id: SLOT, enabled: true, repo: root }],
    }),
  );
  await loadFleetStatus(true);
  const report = (status: 'ok' | 'down') =>
    updateMachineMetrics('nudge-host', {
      cpuPercent: 5,
      memoryPercent: 5,
      memoryUsedGb: 1,
      memoryTotalGb: 16,
      diskPercent: 5,
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: new Date().toISOString(),
      egress: {
        status,
        checkedAt: new Date().toISOString(),
        targets: [
          status === 'ok'
            ? { target: 'api.example:443', ok: true }
            : { target: 'api.example:443', ok: false, stage: 'dns', error: 'ENOTFOUND' },
        ],
      },
    });
  snapshot = workerSnapshot('idle');
  reply = { state: 'accepted', submitted: true, accepted: true };
  const config = resolveMonitorConfig(undefined, 'nudge-count');
  const ctx = createMonitorLoopContext({
    runId,
    slotId: SLOT,
    signal: new AbortController().signal,
    initialRun: getRun(runId)!,
    config,
    terminalContract: null,
    state: buildInitialMonitorState(undefined, Date.now()),
    gateWaitMs: 0,
    observations: {},
  });
  const stall = () => handleSingleViolation(ctx, stuck(), 'idle');
  const held = () => getRecentEvents(200).filter((event) => event.type === 'run.host-egress');

  report('down');
  assert.equal(await stall(), null);
  // Any slot's status write drops the cached fleet; the hold must not depend on it.
  await updateSlotStatus(SLOT, { phase: 'working' });
  assert.equal(await stall(), null);
  updateRun(runId, { metrics: { ...getRun(runId)!.metrics, nudgeCount: config.maxNudges } });
  assert.equal(await stall(), null, 'no max-nudges card while the host is down');
  assert.equal(getRun(runId)?.decisions.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(held().length, 1, 'one warning per outage');
  assert.match(
    String(
      getRun(runId)?.steps.find((step) => step.name === 'monitor')?.outputs?.hostEgressWarning,
    ),
    /stuck nudge held, host nudge-host has no outbound network \(api\.example:443 dns ENOTFOUND\)/,
  );

  updateRun(runId, { metrics: { ...getRun(runId)!.metrics, nudgeCount: 0 } });
  report('ok');
  assert.equal(await stall(), null);
  assert.equal(sent.length, 1);
  assert.equal(getRun(runId)?.metrics.nudgeCount, 1);
});
