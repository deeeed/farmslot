import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionInfo, NativeWorkerSessionBinding, Run } from '@farmslot/protocol';

import { makeRun } from '../../../run-engine/test-fixtures.js';

import {
  resolveNativeDispatchRestart,
  shouldRestartNativeWorkerOnDispatchReplay,
} from './native-dispatch-restart.js';

function nativeRun(
  bindingOverrides: Partial<NativeWorkerSessionBinding> = {},
  dispatchStatus: 'done' | 'failed' = 'done',
  runStatus: Run['status'] = 'blocked',
  dispatchOutputs?: Record<string, unknown>,
): { run: Run; dispatchIdx: number } {
  const base = makeRun({
    flowType: 'dev',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: dispatchStatus },
      { name: 'monitor', status: runStatus === 'monitoring' ? 'running' : 'failed' },
    ],
  });
  const dispatchIdx = base.steps.findIndex((step) => step.name === 'dispatch');
  const binding: NativeWorkerSessionBinding = {
    sessionId: 'sess-1',
    leaseId: 'lease-1',
    commandId: 'cmd-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'macpro',
    launchRequestedAt: '2026-12-07T08:00:00.000Z',
    acceptedAt: '2026-12-07T08:00:05.000Z',
    ...bindingOverrides,
  };
  const run: Run = {
    ...base,
    transport: 'native',
    status: runStatus,
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: runStatus === 'monitoring' ? 'working' : 'blocked',
        slotId: 'macpro-mm-1',
        runId: base.id,
        nativeSession: binding,
      },
    ],
    steps: base.steps.map((step, index) =>
      index < dispatchIdx
        ? { ...step, status: 'done' }
        : index === dispatchIdx
          ? {
              ...step,
              status: dispatchStatus,
              ...(dispatchOutputs ? { outputs: dispatchOutputs } : {}),
            }
          : step,
    ),
  };
  return { run, dispatchIdx };
}

test('does not implicitly tear down a live accepted native worker on running, paused, or open blocked runs', () => {
  for (const status of ['monitoring', 'paused', 'blocked'] as const) {
    const { run, dispatchIdx } = nativeRun({}, 'done', status);
    assert.equal(
      shouldRestartNativeWorkerOnDispatchReplay({
        existing: run,
        dispatchIdx,
        targetIdx: dispatchIdx,
        adoptedTaskSignal: null,
      }),
      false,
      `open accepted native worker on ${status} run must not be restarted implicitly`,
    );
  }
});

test('restarts native worker on dispatch replay only when binding has host-confirmed closedAt or releasedAt', () => {
  const closed = nativeRun(
    { acceptedAt: undefined, closedAt: '2026-12-07T08:10:00.000Z' },
    'failed',
    'reconciling',
  );
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: closed.run,
      dispatchIdx: closed.dispatchIdx,
      targetIdx: closed.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    true,
  );

  const released = nativeRun(
    { acceptedAt: undefined, releasedAt: '2026-12-07T08:10:00.000Z' },
    'failed',
    'blocked',
  );
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: released.run,
      dispatchIdx: released.dispatchIdx,
      targetIdx: released.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    true,
  );
});

test('preserves reconciliation when dispatch failed on an open binding or pending recovery exists', () => {
  const openFailed = nativeRun({ acceptedAt: undefined }, 'failed', 'failed');
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: openFailed.run,
      dispatchIdx: openFailed.dispatchIdx,
      targetIdx: openFailed.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    false,
  );

  const pendingRecovery = nativeRun(
    {
      closedAt: '2026-12-07T08:10:00.000Z',
      recovery: {
        fromGeneration: 'gen-1',
        commandId: 'cmd-1',
        requestedAt: '2026-12-07T08:00:00.000Z',
      },
    },
    'done',
    'reconciling',
  );
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: pendingRecovery.run,
      dispatchIdx: pendingRecovery.dispatchIdx,
      targetIdx: pendingRecovery.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    false,
  );
});

function hostSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'macpro',
    workerManaged: true,
    workerLeaseId: 'lease-1',
    generation: 'gen-1',
    hostPid: 1,
    nativeSessionId: 'native-conv-1',
    runner: 'claude',
    cwd: '/repo',
    executable: 'claude',
    version: '1.0',
    mode: 'default',
    accountMode: 'native',
    accountContextId: 'acct',
    state: 'closed',
    processStopped: true,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

test('resolveNativeDispatchRestart checks host session identity and restarts in one replay only on confirmed stop', async () => {
  const { run, dispatchIdx } = nativeRun({ generation: 'gen-1' }, 'done', 'blocked');

  // Matching sessionId + workerLeaseId + generation + closed/failed + processStopped -> restart in one replay.
  assert.equal(
    await resolveNativeDispatchRestart({
      existing: run,
      dispatchIdx,
      targetIdx: dispatchIdx,
      adoptedTaskSignal: null,
      probeSession: async () => hostSession({ state: 'closed', processStopped: true }),
    }),
    true,
  );

  // Live worker, unconfirmed stop, mismatched lease/generation, or unreachable host -> fail closed (false).
  const nonStopCases: Array<[string, () => Promise<NativeSessionInfo | null>]> = [
    ['live worker', async () => hostSession({ state: 'running', processStopped: false })],
    ['unconfirmed stop', async () => hostSession({ state: 'closed', processStopped: false })],
    ['mismatched lease', async () => hostSession({ workerLeaseId: 'other-lease' })],
    ['mismatched generation', async () => hostSession({ generation: 'gen-2' })],
    ['session absent', async () => null],
    [
      'unreachable host',
      async () => {
        throw new Error('Native execution node is unavailable');
      },
    ],
  ];
  for (const [label, probeSession] of nonStopCases) {
    assert.equal(
      await resolveNativeDispatchRestart({
        existing: run,
        dispatchIdx,
        targetIdx: dispatchIdx,
        adoptedTaskSignal: null,
        probeSession,
      }),
      false,
      label,
    );
  }
});
