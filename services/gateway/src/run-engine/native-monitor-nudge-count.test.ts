import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import { NATIVE_WORKER_SEND } from '@farmslot/agent-runtime/native';
import type {
  MonitorViolation,
  NativeSessionReadResult,
  NativeSessionSendResult,
} from '@farmslot/protocol';

const SLOT = 'nudge-count-slot';
const OWNER = 'fixture-service';
const root = mkdtempSync(path.join(os.tmpdir(), 'native-nudge-count-'));
const statusFile = path.join(root, 'farm-status.json');
process.env.FARMSLOT_TEST_STATUS_FILE = statusFile;
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = OWNER;
after(() => rmSync(root, { recursive: true, force: true }));

await import('../core/private-pool.test-support.js');

// Only the execution host is replaced. Its replies use the shapes the native manager returns; the
// run store, worker control, monitor nudge and eval package code are the production modules.
let snapshot: NativeSessionReadResult;
let reply: Omit<NativeSessionSendResult, 'commandId'>;
let sent: string[] = [];
let loseReply = false;
const node = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (_owner: string, method: string, params: { commandId: string }) => {
      if (method !== NATIVE_WORKER_SEND) return snapshot;
      sent.push(params.commandId);
      if (loseReply) throw new Error('execution node disconnected');
      return { commandId: params.commandId, ...reply };
    },
  },
});

const { freezeEvalFirstOutputPackage, finalizeEvalResultPackageForRun } =
  await import('../evals/package-store.js');
const { firstOutputFixture } = await import('../evals/first-output.test-support.js');
const { createRun, getRun, runsDirectory, updateRun } = await import('../runs/store.js');
const { sendNudge } = await import('./run-monitor/nudges.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');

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
    const result = await eligibility(runId);
    assert.equal(result?.status, 'invalid');
    assert.match(result?.reason ?? '', /nudged the worker/);

    // While the worker runs that turn, the next poll neither sends nor counts again.
    snapshot = workerSnapshot('running');
    assert.equal(await nudge(runId, stuck()), false);
    assert.equal(sent.length, 1);
    assert.equal(getRun(runId)?.metrics.nudgeCount, 1);
  });

test('a nudge whose send reply was lost is retried under the same command and counted once', async (t) => {
  const runId = monitoredRun(t);
  snapshot = workerSnapshot('idle');
  reply = { state: 'unknown', submitted: true, accepted: false };
  loseReply = true;
  assert.equal(await nudge(runId, stuck()), false);
  loseReply = false;
  assert.equal(await nudge(runId, stuck()), true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.equal(await persistedNudgeCount(runId), 1);
});

test('a native nudge that was not attempted is not counted and leaves the trial eligible', async (t) => {
  const runId = monitoredRun(t);
  snapshot = workerSnapshot('running');
  const violation = stuck();
  assert.equal(await nudge(runId, violation), false);
  assert.equal(sent.length, 0);
  assert.equal(getRun(runId)?.metrics.nudgeCount, 0);
  assert.equal(violation.nudgeSent, null);
  assert.equal((await eligibility(runId))?.status, 'eligible');
});
