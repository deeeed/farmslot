import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NodeLinkFailure, PipelineSteps as S } from '@farmslot/protocol';

import {
  NodeSupportPendingError,
  pendingDeliveryErrorOptions,
  recordPendingDeliveryError,
} from '../node-support/delivery-wait.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

import { makeRun } from './test-fixtures.js';
import {
  canRetryTransientStepFailure,
  executeStepWithTransientRetry,
  isRetryableTransientStepError,
} from './transient-step-retry.js';

test('classifies only typed pre-admission CAPACITY/BACKPRESSURE/RESOURCE_BUSY and NodeSupportPendingError (zero text regex)', () => {
  assert.equal(
    isRetryableTransientStepError(
      new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
        admitted: false,
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableTransientStepError(
      new NodeLinkFailure(
        'RESOURCE_BUSY',
        'The original resource owner has not confirmed closeout.',
        { admitted: false },
      ),
    ),
    true,
  );
  assert.equal(
    isRetryableTransientStepError(
      new NodeSupportPendingError(
        'node support bundle abcd1234 for macpro-mm-1 still being delivered after 5000ms (verifying; 0 of 100 bytes left to send, 2 files)',
      ),
    ),
    true,
  );
  assert.equal(
    isRetryableTransientStepError(
      new NodeSupportPendingError(
        'node support bundle abcd1234 for macpro-mm-1 was not delivered within its 60000ms deadline',
      ),
    ),
    true,
  );
  const result = recordPendingDeliveryError(
    { exitCode: 124, stdout: '', stderr: 'still being delivered' },
    new NodeSupportPendingError('bundle deadline expired'),
  );
  assert.equal(
    isRetryableTransientStepError(
      new Error('prepare deps setup failed', pendingDeliveryErrorOptions(result)),
    ),
    true,
  );
  // Plain text / missing admitted:false must NEVER match via regex.
  assert.equal(
    isRetryableTransientStepError(
      new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.'),
    ),
    false,
  );
  assert.equal(
    isRetryableTransientStepError(new NodeLinkFailure('RESOURCE_BUSY', 'Owner busy.')),
    false,
  );
  assert.equal(
    isRetryableTransientStepError(
      new Error('stderr: node support bundle still being delivered after 5000ms'),
    ),
    false,
  );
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
});

test('allows retry in pre-branch PREPARE and pre-launch DISPATCH, but blocks PREPARE after branch setup starts', () => {
  const err = new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
    admitted: false,
  });
  const freshRun = makeRun({ flowType: 'dev' });
  assert.equal(canRetryTransientStepFailure(freshRun, S.FIND_SLOT, err), true);
  assert.equal(canRetryTransientStepFailure(freshRun, S.WRITE_TASK, err), true);
  assert.equal(canRetryTransientStepFailure(freshRun, S.PREPARE, err), true);
  assert.equal(canRetryTransientStepFailure(freshRun, S.DISPATCH, err), true);
  assert.equal(canRetryTransientStepFailure(freshRun, S.MONITOR, err), false);

  const branchStartedRun = makeRun({
    flowType: 'dev',
    engineState: {
      prepareBranch: { slotId: 'slot-1', branch: 'fix/proj-1', started: true },
    },
  });
  assert.equal(
    canRetryTransientStepFailure(branchStartedRun, S.PREPARE, err),
    false,
    'PREPARE must not retry whole step after prepareBranch.started is persisted',
  );

  const launchedRun = {
    ...makeRun({ flowType: 'dev' }),
    agentContexts: [
      {
        id: 'dev',
        role: 'dev' as const,
        label: 'Dev',
        status: 'launching' as const,
        slotId: 'slot-1',
        runId: 'run-1',
        nativeSession: {
          sessionId: 's-1',
          leaseId: 'l-1',
          commandId: 'c-1',
          ownerPrincipalId: 'owner',
          executionNodeId: 'macpro',
          launchRequestedAt: '2026-12-07T09:00:00.000Z',
        },
      },
    ],
  };
  assert.equal(canRetryTransientStepFailure(launchedRun, S.DISPATCH, err), false);
});

test('executeStepWithTransientRetry backs off, succeeds after transient failures, and interrupts sleep on stop', async () => {
  const run = makeRun({ flowType: 'dev' });
  const retries: number[] = [];
  let calls = 0;
  const output = await executeStepWithTransientRetry({
    execute: async () => {
      calls += 1;
      if (calls === 1) {
        throw new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
          admitted: false,
        });
      }
      if (calls === 2) {
        throw new NodeSupportPendingError(
          'node support bundle deadbeef for slot-1 still being delivered after 5000ms',
        );
      }
      return { ok: true };
    },
    getRun: () => run,
    stepName: S.PREPARE,
    isStopped: () => false,
    onRetry: (attempt) => retries.push(attempt),
    delaysMs: [5, 10, 20],
    sleep: async () => {},
  });
  assert.deepEqual(output, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(retries, [1, 2]);

  // Interruptible default sleep exits promptly when isStopped flips mid-wait.
  let stopped = false;
  const started = Date.now();
  setTimeout(() => {
    stopped = true;
  }, 40);
  await assert.rejects(
    executeStepWithTransientRetry({
      execute: async () => {
        throw new NodeSupportPendingError('still delivering');
      },
      getRun: () => run,
      stepName: S.WRITE_TASK,
      isStopped: () => stopped,
      onRetry: () => {},
      delaysMs: [5_000],
    }),
    NodeSupportPendingError,
  );
  assert.ok(Date.now() - started < 500, 'default sleep must abort promptly when run stops');
});
