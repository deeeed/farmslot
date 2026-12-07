import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeWorkerSessionBinding, Run } from '@farmslot/protocol';

import { makeRun } from '../../../run-engine/test-fixtures.js';

import { shouldRestartNativeWorkerOnDispatchReplay } from './native-dispatch-restart.js';

function nativeRun(
  bindingOverrides: Partial<NativeWorkerSessionBinding> = {},
  dispatchStatus: 'done' | 'failed' = 'done',
  dispatchOutputs?: Record<string, unknown>,
): { run: Run; dispatchIdx: number } {
  const base = makeRun({
    flowType: 'dev',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: dispatchStatus },
      { name: 'monitor', status: 'failed' },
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
    status: 'blocked',
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'blocked',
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

test('restarts native worker on dispatch replay when prior dispatch already settled and run later blocked', () => {
  const { run, dispatchIdx } = nativeRun();
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: run,
      dispatchIdx,
      targetIdx: dispatchIdx,
      adoptedTaskSignal: null,
    }),
    true,
  );
});

test('restarts native worker on dispatch replay when prior native binding is already closed or released', () => {
  const closed = nativeRun(
    { acceptedAt: undefined, closedAt: '2026-12-07T08:10:00.000Z' },
    'failed',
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
  const uncertain = nativeRun({ acceptedAt: undefined }, 'failed', {
    nativeWorkerOperationUncertain: 'delivery',
  });
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: uncertain.run,
      dispatchIdx: uncertain.dispatchIdx,
      targetIdx: uncertain.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    false,
  );

  const openFailed = nativeRun({ acceptedAt: undefined }, 'failed');
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: openFailed.run,
      dispatchIdx: openFailed.dispatchIdx,
      targetIdx: openFailed.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    false,
  );

  const pendingRecovery = nativeRun({
    recovery: {
      commandId: 'rec-1',
      fromGeneration: 'gen-1',
      requestedAt: '2026-12-07T08:05:00.000Z',
    },
  });
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: pendingRecovery.run,
      dispatchIdx: pendingRecovery.dispatchIdx,
      targetIdx: pendingRecovery.dispatchIdx,
      adoptedTaskSignal: null,
    }),
    false,
  );

  const adopted = nativeRun();
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: adopted.run,
      dispatchIdx: adopted.dispatchIdx,
      targetIdx: adopted.dispatchIdx,
      adoptedTaskSignal: {
        status: 'running',
        attemptId: 'att-1',
        timestamp: '2026-12-07T08:01:00.000Z',
      },
    }),
    false,
  );
});
