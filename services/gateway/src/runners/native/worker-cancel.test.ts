import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import {
  NATIVE_WORKER_CANCEL_COMMAND,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_STEER,
} from '@farmslot/agent-runtime/native';
import {
  type AcceptanceRegistration,
  type AgentContext,
  Methods,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  type Principal,
} from '@farmslot/protocol';

const home = mkdtempSync(path.join(tmpdir(), 'worker-cancel-'));
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_RUNS_DIR = path.join(home, 'runs');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'runner-service';
after(async () => {
  await persistRunNow(run, 'cancel test teardown');
  rmSync(home, { recursive: true, force: true });
});

await import('../../runtime/mock-pty.test-support.js');
const node = await import('./node.js');
const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
mock.module('./node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (
      _owner: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      if (method === NATIVE_WORKER_READ) return snapshot;
      calls.push({ method, params });
      return { receipt: { commandId: params.commandId } };
    },
  },
});
// The worker owns its slot; the fence rereads that ownership around its checks.
const core = await import('../../core/index.js');
mock.module('../../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async () => ({ current_run_id: run.id, phase: 'working' }),
  },
});
const { createRun, updateRun, persistRunNow } = await import('../../runs/store.js');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');
const { nativeSessionRoute } = await import('../../methods/native-session.js');
const { completionSendBackCommandId, nativeWorkerInstructionCommandId } =
  await import('./worker-control.js');
const service: Principal = {
  id: 'runner-service',
  subject: { type: 'service', displayName: 'Runner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const admin: Principal = {
  ...service,
  id: 'person-admin',
  subject: { type: 'person', displayName: 'Admin' },
};
const run = runWithSessionOriginator(service, () =>
  createRun({
    project: 'cancel-fixture',
    flowType: 'dev',
    ticketOrPr: 'CANCEL',
    transport: 'native',
  }),
);
const binding: NativeWorkerSessionBinding = {
  sessionId: 'session',
  leaseId: 'lease',
  generation: 'generation',
  commandId: 'task',
  executionNodeId: 'local',
  ownerPrincipalId: service.id,
  acceptedAt: new Date().toISOString(),
};
const worker: AgentContext = {
  id: 'dev',
  role: 'dev',
  label: 'Dev',
  status: 'working',
  runId: run.id,
  slotId: 'slot',
  nativeSession: binding,
  nativeSessionHistory: [
    {
      ...binding,
      leaseId: 'earlier',
      commandId: 'earlier-task',
      recovery: { fromGeneration: 'earliest', commandId: 'recovery' },
    },
  ],
};
const subtask: AgentContext = {
  id: 'subtask',
  role: 'dev',
  label: 'Subtask',
  status: 'working',
  runId: run.id,
  slotId: 'slot',
  nativeSessionOwner: { contextId: worker.id, sessionId: binding.sessionId, leaseId: 'lease' },
  nativeCommandId: 'subtask-instruction',
};
updateRun(run.id, { status: 'monitoring', slotId: 'slot', agentContexts: [worker, subtask] });
const target = {
  runId: run.id,
  contextId: worker.id,
  generation: binding.generation!,
  leaseId: binding.leaseId,
};
const snapshot: NativeSessionReadResult = {
  session: {
    id: binding.sessionId,
    generation: 'generation',
    hostPid: 1,
    runner: 'codex',
    nativeSessionId: 'conversation',
    ownerPrincipalId: service.id,
    executionNodeId: 'local',
    accountContextId: 'account',
    cwd: home,
    executable: 'codex',
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    workerManaged: true,
    workerLeaseId: binding.leaseId,
    state: 'running',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
      cancelQueued: true,
      steer: true,
    },
  },
  commands: [],
  events: [],
  pendingRequests: [],
  cursor: 0,
  hasMore: false,
  scope: { leaseId: binding.leaseId, startAfter: 0, endAt: 0, released: false },
};
const registration: AcceptanceRegistration = {
  schemaVersion: 1,
  runId: run.id,
  revision: 1,
  intake: {
    provider: 'github',
    repository: 'example/repo',
    prNumber: 1,
    headSha: 'a'.repeat(40),
    capturedAt: '2026-10-31T00:00:00Z',
  },
  original: [],
  derived: [],
  units: [],
};
const cancel = (commandId: unknown, pin = target) =>
  runWithSessionOriginator(admin, () =>
    nativeSessionRoute(
      Methods.NATIVE_SESSION_CANCEL,
      { sessionId: binding.sessionId, executionNodeId: 'local', worker: pin, commandId },
      admin,
    ),
  );

test('a pinned worker removes only a message its operator queued, through the input fence', async () => {
  assert.deepEqual(await cancel('operator-message'), {
    receipt: { commandId: 'operator-message' },
  });
  assert.deepEqual(calls, [
    {
      method: NATIVE_WORKER_CANCEL_COMMAND,
      params: {
        sessionId: 'session',
        executionNodeId: 'local',
        generation: 'generation',
        leaseId: 'lease',
        commandId: 'operator-message',
      },
    },
  ]);
  for (const commandId of [
    'task',
    'earlier-task',
    'recovery',
    'subtask-instruction',
    nativeWorkerInstructionCommandId(run.id, binding, 'monitor-nudge', 'Keep going'),
    completionSendBackCommandId('decision'),
  ])
    await assert.rejects(cancel(commandId), /Farmslot sent this worker instruction/);
  await assert.rejects(cancel('operator-message', { ...target, leaseId: 'stale' }), /stale/);
  await assert.rejects(cancel(undefined), /requires commandId/);
  updateRun(run.id, { acceptanceRegistration: registration });
  await assert.rejects(cancel('operator-message'), /records worker messages for acceptance/);
  assert.equal(calls.length, 1);
});

test('a worker whose messages are acceptance sources reads without the removal capability', async () => {
  const read = async () =>
    (
      (await runWithSessionOriginator(admin, () =>
        nativeSessionRoute(
          Methods.NATIVE_SESSION_READ,
          { sessionId: binding.sessionId, executionNodeId: 'local', worker: target },
          admin,
        ),
      )) as NativeSessionReadResult
    ).session.capabilities;
  updateRun(run.id, { acceptanceRegistration: undefined });
  assert.deepEqual([(await read()).cancelQueued, (await read()).steer], [true, true]);
  updateRun(run.id, { acceptanceRegistration: registration });
  // The other capabilities pass through unchanged.
  const { cancelQueued: _removal, steer: _steer, ...others } = snapshot.session.capabilities;
  assert.deepEqual(await read(), others);
});

test('a pinned worker steers through the input fence; a run recording acceptance refuses it', async () => {
  const steer = (delivery: unknown, pin = target) =>
    runWithSessionOriginator(admin, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_SEND,
        {
          sessionId: binding.sessionId,
          executionNodeId: 'local',
          worker: pin,
          commandId: 'steered',
          text: 'Also check the tests.',
          delivery,
        },
        admin,
      ),
    );
  updateRun(run.id, { acceptanceRegistration: undefined });
  calls.length = 0;
  await steer('steer');
  assert.deepEqual(calls, [
    {
      method: NATIVE_WORKER_STEER,
      params: {
        sessionId: 'session',
        executionNodeId: 'local',
        generation: 'generation',
        leaseId: 'lease',
        commandId: 'steered',
        text: 'Also check the tests.',
      },
    },
  ]);
  await assert.rejects(steer('now'), /delivery must be 'steer'/);
  await assert.rejects(steer('steer', { ...target, leaseId: 'stale' }), /stale/);
  updateRun(run.id, { acceptanceRegistration: registration });
  await assert.rejects(steer('steer'), /cannot join the running turn/);
  assert.equal(calls.length, 1);
});

test('a pinned worker reads a queued file under its recorded lease; an ended one is refused', async () => {
  const read = (pin = target) =>
    runWithSessionOriginator(admin, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_ATTACHMENT_READ,
        {
          sessionId: binding.sessionId,
          executionNodeId: 'local',
          worker: pin,
          attachmentId: 'file',
          chunkIndex: 0,
          // A client's own lease never reaches the host.
          leaseId: 'forged',
        },
        admin,
      ),
    );
  calls.length = 0;
  await read();
  assert.deepEqual(calls, [
    {
      method: Methods.NATIVE_SESSION_ATTACHMENT_READ,
      params: {
        sessionId: 'session',
        executionNodeId: 'local',
        worker: target,
        attachmentId: 'file',
        chunkIndex: 0,
        generation: 'generation',
        leaseId: 'lease',
      },
    },
  ]);
  await assert.rejects(read({ ...target, leaseId: 'stale' }), /stale/);
  await assert.rejects(read({ ...target, leaseId: 'earlier' }), /unavailable for task history/);
  assert.equal(calls.length, 1);
});

test('a run recording acceptance rejects attachments instead of silently dropping them', async () => {
  updateRun(run.id, { acceptanceRegistration: registration });
  calls.length = 0;
  await assert.rejects(
    () =>
      runWithSessionOriginator(admin, () =>
        nativeSessionRoute(
          Methods.NATIVE_SESSION_SEND,
          {
            sessionId: binding.sessionId,
            executionNodeId: 'local',
            worker: target,
            commandId: 'with-att',
            text: 'Inspect this screenshot',
            attachments: [{ attachmentId: 'att-1' }],
          },
          admin,
        ),
      ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'INVALID_PARAMS');
      assert.match(
        (error as Error).message,
        /attachments are not supported when routing through acceptance-recorded run operator messages/,
      );
      return true;
    },
  );
  assert.equal(calls.length, 0);
});
