import assert from 'node:assert/strict';
import test from 'node:test';

import type { ExecResult } from '@farmslot/protocol';

import { runSlotProbeBatches, type SlotProbeBatch } from '../methods/slot-probe-batch.js';

import { runLoggedProbeBatch } from './probe-failure-log.js';

type BatchRun = () => Promise<ExecResult>;
const ran: BatchRun = async () => ({ stdout: '', stderr: '', exitCode: 0 });
const pending: BatchRun = async () => ({ stdout: '', stderr: 'still delivering', exitCode: 124 });
const fails =
  (message: string): BatchRun =>
  async () => {
    throw new Error(message);
  };
const unmounted = fails('Node support activation failed: repo volume not mounted: /Volumes/x');

/** One fleet refresh of a slot with a plain probe and a farm-script probe. */
async function refresh(slotId: string, runs: Record<SlotProbeBatch, BatchRun>): Promise<void> {
  await runSlotProbeBatches(['git head', 'farm hook'], {
    needsBundle: (command) => command.startsWith('farm'),
    timeoutSeconds: 2,
    runBatch: (_script, batch) => runLoggedProbeBatch(slotId, batch, runs[batch]),
  });
}

test('an unchanged support failure is logged once while the plain batch keeps running', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  await refresh('node-a-1', { plain: ran, support: unmounted });
  await refresh('node-a-1', { plain: ran, support: unmounted });
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    [
      [
        '[fleet.refresh] node-a-1: slot probes did not run',
        'Node support activation failed: repo volume not mounted: /Volumes/x',
      ],
    ],
  );
  await refresh('node-a-2', { plain: ran, support: unmounted });
  assert.equal(warn.mock.callCount(), 2, 'another slot logs its own');
  await refresh('node-a-1', { plain: ran, support: pending });
  await refresh('node-a-1', { plain: ran, support: unmounted });
  assert.equal(warn.mock.callCount(), 2, 'a batch that timed out has not recovered');
  await refresh('node-a-1', { plain: ran, support: fails('activation lock timeout') });
  assert.equal(warn.mock.callCount(), 3, 'a different reason is logged');
  await refresh('node-a-1', { plain: ran, support: ran });
  await refresh('node-a-1', { plain: ran, support: fails('activation lock timeout') });
  assert.equal(warn.mock.callCount(), 4, 'a failure after a recovery is logged');
});

test('a reason both batches share is logged once', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const offline = fails('ssh: connect timed out');
  await refresh('node-b-1', { plain: offline, support: offline });
  await refresh('node-b-1', { plain: offline, support: offline });
  assert.equal(warn.mock.callCount(), 1);
});
