import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionInfo, NativeWorkerSessionBinding, Run } from '@farmslot/protocol';

import { makeRun } from '../../../run-engine/test-fixtures.js';

import {
  assertConfirmedStoppedBindingCurrent,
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

test('resolveNativeDispatchRestart checks host session identity, bounds timeout, skips on explicit restart, and revalidates before restart', async () => {
  const { run, dispatchIdx } = nativeRun({ generation: 'gen-1' }, 'done', 'blocked');

  // 1. Matching sessionId + workerLeaseId + generation + closed/failed + processStopped -> restart with binding proof.
  const confirmed = await resolveNativeDispatchRestart({
    existing: run,
    dispatchIdx,
    targetIdx: dispatchIdx,
    adoptedTaskSignal: null,
    probeSession: async () => hostSession({ state: 'closed', processStopped: true }),
  });
  assert.equal(confirmed.restart, true);
  assert.equal(confirmed.confirmedStoppedBinding?.generation, 'gen-1');

  // Revalidation passes when the binding is unchanged, and throws if a concurrent resume replaced it.
  assert.doesNotThrow(() =>
    assertConfirmedStoppedBindingCurrent(run.id, confirmed.confirmedStoppedBinding, () => run),
  );
  const replaced = nativeRun({ generation: 'gen-2' }, 'done', 'monitoring').run;
  assert.throws(
    () =>
      assertConfirmedStoppedBindingCurrent(
        run.id,
        confirmed.confirmedStoppedBinding,
        () => replaced,
      ),
    /Native worker session changed while confirming stop/,
  );

  // 2. Skip probe when explicit freshDispatch / runner override already forces restart.
  let probed = 0;
  const skipped = await resolveNativeDispatchRestart({
    existing: run,
    dispatchIdx,
    targetIdx: dispatchIdx,
    adoptedTaskSignal: null,
    skipHostProbe: true,
    probeSession: async () => {
      probed += 1;
      return hostSession();
    },
  });
  assert.equal(skipped.restart, false);
  assert.equal(probed, 0);

  // 3. Missing generation on binding fails closed without probing.
  const noGen = nativeRun({ generation: undefined }, 'done', 'blocked');
  assert.equal(
    (
      await resolveNativeDispatchRestart({
        existing: noGen.run,
        dispatchIdx: noGen.dispatchIdx,
        targetIdx: noGen.dispatchIdx,
        adoptedTaskSignal: null,
        probeSession: async () => hostSession(),
      })
    ).restart,
    false,
  );

  // 4. Slow host probe times out within probeTimeoutMs and fails closed.
  const timedOut = await resolveNativeDispatchRestart({
    existing: run,
    dispatchIdx,
    targetIdx: dispatchIdx,
    adoptedTaskSignal: null,
    probeTimeoutMs: 25,
    probeSession: () => new Promise(() => {}),
  });
  assert.equal(timedOut.restart, false);

  // 5. Live worker, unconfirmed stop, mismatched lease/generation, or unreachable host -> fail closed (false).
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
      (
        await resolveNativeDispatchRestart({
          existing: run,
          dispatchIdx,
          targetIdx: dispatchIdx,
          adoptedTaskSignal: null,
          probeSession,
        })
      ).restart,
      false,
      label,
    );
  }
});

test('resolveNativeDispatchRestart never clears a static review workspace binding on dispatch replay', async () => {
  const { run, dispatchIdx } = nativeRun({ closedAt: '2026-12-09T00:00:00Z' }, 'done', 'blocked');
  run.reviewWorkspace = {
    workspaceId: 'ws-1',
    machine: 'local',
    executionNodeId: 'local',
    checkoutPath: '/owned/runs/ws-1/source',
    taskPath: '/owned/runs/ws-1/task',
    artifactPath: '/owned/runs/ws-1/task/artifacts',
    retainedAt: '2026-12-09T00:00:00Z',
  };
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: run,
      dispatchIdx,
      targetIdx: dispatchIdx,
      adoptedTaskSignal: null,
    }),
    false,
  );
  const resolved = await resolveNativeDispatchRestart({
    existing: run,
    dispatchIdx,
    targetIdx: dispatchIdx,
    adoptedTaskSignal: null,
    probeSession: async () => hostSession(),
  });
  assert.equal(resolved.restart, false);
});

test('resolveNativeDispatchRestart forces fresh restart when blocked on context-too-large', async () => {
  const { run, dispatchIdx } = nativeRun({ acceptedAt: '2026-12-10T00:00:00Z' }, 'done', 'blocked');
  run.decisions = [
    {
      id: 'dec-413',
      type: 'monitor_context_too_large',
      title: 'Context too large',
      description: '413 ContentTooLarge',
      actions: [
        { id: 'replay-fresh-session', label: 'Replay with Fresh Session', style: 'primary' },
      ],
      createdAt: '2026-12-10T00:01:00Z',
      context: { blockedReason: 'context-too-large', errorCode: 'context-too-large' },
    },
  ];
  assert.equal(
    shouldRestartNativeWorkerOnDispatchReplay({
      existing: run,
      dispatchIdx,
      targetIdx: dispatchIdx,
      adoptedTaskSignal: null,
    }),
    true,
  );
  const resolvedFromDecision = await resolveNativeDispatchRestart({
    existing: run,
    dispatchIdx,
    targetIdx: dispatchIdx,
    adoptedTaskSignal: null,
  });
  assert.equal(resolvedFromDecision.restart, true);
  assert.equal(resolvedFromDecision.confirmedStoppedBinding, undefined);

  // Even without an open decision card, a live host session carrying errorCode='context-too-large' forces restart.
  const withoutDecision = nativeRun(
    { generation: 'gen-1', acceptedAt: '2026-12-10T00:00:00Z' },
    'done',
    'blocked',
  );
  const resolvedFromHost = await resolveNativeDispatchRestart({
    existing: withoutDecision.run,
    dispatchIdx: withoutDecision.dispatchIdx,
    targetIdx: withoutDecision.dispatchIdx,
    adoptedTaskSignal: null,
    probeSession: async () =>
      hostSession({
        state: 'idle',
        processStopped: false,
        errorCode: 'context-too-large',
        error: '413 Request Entity Too Large',
      }),
  });
  assert.equal(resolvedFromHost.restart, true);
  assert.equal(resolvedFromHost.confirmedStoppedBinding, undefined);
});
