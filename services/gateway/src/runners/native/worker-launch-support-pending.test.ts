import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withSlotCommandExecutor } from '../../core/exec-scope.js';
import {
  NodeSupportPendingError,
  pendingDeliveryTimeoutResult,
} from '../../node-support/delivery-wait.js';
import { makeVars } from '../test-fixtures.js';

import { prepareNativeWorkerLaunch } from './worker-launch.js';

const pending = new NodeSupportPendingError(
  'node support bundle 7da76488 for review-slot still being delivered after 15000ms (activating; 0 of 10 bytes left to send, 2 files)',
);

/** Launch a remote reviewer whose first `pendingReads` account reads find the bundle in delivery. */
async function launchReviewer(
  pendingReads: number,
  account: { prepareAccount: boolean; accountLabel?: string } = { prepareAccount: true },
) {
  let reads = 0;
  const launch = withSlotCommandExecutor(
    async (_vars, command) => {
      if (!command.includes('provider-account-cli.mjs'))
        return { exitCode: 1, stdout: '', stderr: '' };
      reads += 1;
      if (reads <= pendingReads) return pendingDeliveryTimeoutResult(124, pending);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, label: 'work', provider: 'claude', authPath: '/seat' }),
        stderr: '',
      };
    },
    () =>
      prepareNativeWorkerLaunch({
        vars: makeVars({ machine: 'remote-node', host: 'remote-node.invalid' }),
        project: {},
        runner: 'claude',
        model: 'opus',
        role: 'review',
        reviewValidationDepth: 'static-code',
        safetyTier: 'sandboxed',
        taskDir: '/task',
        leaseId: 'lease',
        sessionId: 'session',
        ...account,
      }),
  );
  const settled = await launch.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return { settled, reads };
}

test('a review launch waits for a finalizing support bundle, a bounded number of times', async (t) => {
  // Only the clock is replaced: every retry wait fires on the next turn.
  const realSetTimeout = globalThis.setTimeout;
  const waits: number[] = [];
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  globalThis.setTimeout = Object.assign(
    (callback: () => void, ms?: number) => {
      if (ms) waits.push(ms);
      return realSetTimeout(callback, 0);
    },
    { __promisify__: realSetTimeout.__promisify__ },
  );
  const recovered = await launchReviewer(1);
  assert.equal('value' in recovered.settled && recovered.settled.value.accountLabel, 'work');
  assert.equal(recovered.reads, 2);

  // A resumed reviewer keeps its recorded account and reads it by name.
  const resumed = await launchReviewer(1, { prepareAccount: false, accountLabel: 'work' });
  assert.equal(
    'value' in resumed.settled && resumed.settled.value.launch.environment.set.CLAUDE_CONFIG_DIR,
    '/seat',
  );
  assert.equal(resumed.reads, 2);

  const stuck = await launchReviewer(Infinity);
  assert.equal('error' in stuck.settled && stuck.settled.error, pending);
  assert.equal(stuck.reads, 3);
  assert.deepEqual(waits, [2_000, 2_000, 2_000, 5_000]);
});
