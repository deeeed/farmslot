import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NodeLinkFailure, PipelineSteps as S, type Run } from '@farmslot/protocol';

import { NodeSupportPendingError } from '../node-support/remote-command.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

import { makeRun } from './test-fixtures.js';
import {
  canRetryTransientStepFailure,
  executeStepWithTransientRetry,
  isRetryableTransientStepError,
} from './transient-step-retry.js';

test('classifies pre-admission CAPACITY, NodeSupportPendingError, and wrapped causes as retryable', () => {
  const cap = new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
    admitted: false,
  });
  assert.equal(isRetryableTransientStepError(cap), true);
  assert.equal(
    isRetryableTransientStepError(new Error('resource unavailable', { cause: cap })),
    true,
  );
  assert.equal(
    isRetryableTransientStepError(
      new NodeSupportPendingError(
        'node support bundle 12345678 still being delivered after 5000ms',
      ),
    ),
    true,
  );
  assert.equal(
    isRetryableTransientStepError(
      new Error(
        'Prepare failed: node support bundle abcd1234 still being delivered after 5000ms (verifying; 0 of 100 bytes left to send)',
      ),
    ),
    true,
  );
  assert.equal(isRetryableTransientStepError(new NodeLinkFailure('CAPACITY', 'ambiguous')), false);
  assert.equal(
    isRetryableTransientStepError(
      new NativeWorkerOperationUncertainError(
        'launch',
        'Node resource grant capacity reached.',
        undefined,
      ),
    ),
    false,
  );
  assert.equal(isRetryableTransientStepError(new Error('typecheck failed')), false);
});

test('allows retry in pre-worker steps and pre-launch dispatch, but never after worker launch', () => {
  const cap = new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
    admitted: false,
  });
  const base = makeRun({ flowType: 'dev' });
  assert.equal(canRetryTransientStepFailure(base, S.PREPARE, cap), true);
  assert.equal(canRetryTransientStepFailure(base, S.WRITE_TASK, cap), true);
  assert.equal(canRetryTransientStepFailure(base, S.DISPATCH, cap), true);
  assert.equal(canRetryTransientStepFailure(base, S.MONITOR, cap), false);
  assert.equal(canRetryTransientStepFailure(base, S.COMPLETE, cap), false);

  const launchedNative: Run = {
    ...base,
    transport: 'native',
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'launching',
        slotId: 'macpro-1',
        runId: base.id,
        nativeSession: {
          sessionId: 's1',
          leaseId: 'l1',
          commandId: 'c1',
          ownerPrincipalId: 'owner',
          executionNodeId: 'macpro',
          launchRequestedAt: '2026-12-07T09:00:00.000Z',
        },
      },
    ],
  };
  assert.equal(canRetryTransientStepFailure(launchedNative, S.DISPATCH, cap), false);
});

test('executeStepWithTransientRetry backs off and succeeds after transient failures', async () => {
  const run = makeRun({ flowType: 'dev' });
  const retries: Array<{ attempt: number; delayMs: number }> = [];
  let calls = 0;
  const result = await executeStepWithTransientRetry({
    execute: async () => {
      calls += 1;
      if (calls === 1) {
        throw new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
          admitted: false,
        });
      }
      if (calls === 2) {
        throw new NodeSupportPendingError(
          'node support bundle deadbeef for mini-1 still being delivered after 5000ms (verifying; 0 of 1024 bytes left to send)',
        );
      }
      return { ok: true };
    },
    getRun: () => run,
    stepName: S.PREPARE,
    isStopped: () => false,
    onRetry: (attempt, _max, delayMs) => retries.push({ attempt, delayMs }),
    delaysMs: [10, 20, 40],
    sleep: async () => {},
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(retries, [
    { attempt: 1, delayMs: 10 },
    { attempt: 2, delayMs: 20 },
  ]);
});
