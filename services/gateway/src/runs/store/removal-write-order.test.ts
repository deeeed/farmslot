import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { Run } from '@farmslot/protocol';

import {
  cleanupRuns,
  createRun,
  deleteRun,
  discardUndurableRun,
  getRun,
  isSyntheticLeak,
  quarantineLeakedRun,
  runsDirectory,
  updateRun,
} from '../store.js';

import { enqueueRunWrite } from './persistence.js';

const removals: [string, (run: Run) => Promise<unknown>][] = [
  ['delete', (run) => deleteRun(run.id)],
  ['discard', (run) => discardUndurableRun(run.id)],
  ['quarantine', (run) => quarantineLeakedRun(run)],
  ['cleanup', () => cleanupRuns(false)],
];

for (const [name, remove] of removals)
  test(`${name} removes a run's record after the writes queued before it`, async () => {
    await mkdir(runsDirectory(), { recursive: true });
    // The ticket marks the run as a leaked fixture, which cleanup quarantines.
    const run = createRun({
      flowType: 'dev',
      project: 'example-removal',
      ticketOrPr: 'PUBLISH-DRIFT-1',
    });
    updateRun(run.id, { status: 'cancelled' });
    let land!: () => void;
    const held = new Promise<void>((resolve) => {
      land = resolve;
    });
    // Stands for a write whose rename is still to come.
    const write = enqueueRunWrite(run.id, async () => {
      await held;
      await writeFile(path.join(runsDirectory(), `${run.id}.json`), '{}');
    });
    const removal = remove(run);
    // An unordered removal finishes here, before the write lands.
    await Promise.race([removal, delay(50)]);
    land();
    await Promise.all([write, removal]);
    const left = (await readdir(runsDirectory())).filter((file) => file.startsWith(run.id));
    assert.deepEqual(left, [], 'the landed write does not restore the record');
  });

test('cleanup keeps a run that stops looking like a leak while its writes are pending', async () => {
  const run = createRun({
    flowType: 'dev',
    project: 'example-removal',
    ticketOrPr: 'CLEANUP-1',
  });
  updateRun(run.id, {
    status: 'done',
    completedAt: new Date(Date.parse(run.createdAt) + 100).toISOString(),
  });
  assert.equal(isSyntheticLeak(run), true);
  let land!: () => void;
  const held = new Promise<void>((resolve) => {
    land = resolve;
  });
  const write = enqueueRunWrite(run.id, () => held);
  const cleanup = cleanupRuns(false);
  await delay(50);
  updateRun(run.id, { prNumber: 7 });
  land();
  const [result] = await Promise.all([cleanup, write]);
  assert.equal(result.syntheticRunsDeleted.includes(run.id), false);
  assert.equal(getRun(run.id), run);
  await deleteRun(run.id);
});
