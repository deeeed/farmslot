import assert from 'node:assert/strict';
import { mkdir, readdir } from 'node:fs/promises';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import {
  createRun,
  deleteRun,
  discardUndurableRun,
  persistRunNow,
  quarantineLeakedRun,
  runsDirectory,
  updateRun,
} from '../store.js';

const removals: [string, (run: Run) => Promise<unknown>][] = [
  ['delete', (run) => deleteRun(run.id)],
  ['discard', (run) => discardUndurableRun(run.id)],
  ['quarantine', (run) => quarantineLeakedRun(run)],
];

const recordFiles = async (run: Run) =>
  (await readdir(runsDirectory())).filter((file) => file.startsWith(run.id));

for (const [name, remove] of removals)
  test(`${name} resolves with no write of the run left to land`, { timeout: 4000 }, async () => {
    await mkdir(runsDirectory(), { recursive: true });
    const run = createRun({ flowType: 'dev', project: 'example-removal', ticketOrPr: 'REMOVE' });
    // Large enough that the removal starts while the record's temp file is being written.
    updateRun(run.id, { status: 'cancelled', summary: 'x'.repeat(24 * 1024 * 1024) });
    let landed = false;
    const write = persistRunNow(run).then(() => {
      landed = true;
    });
    while (!(await recordFiles(run)).some((file) => file.includes('.tmp.')))
      await new Promise((resolve) => setImmediate(resolve));
    await remove(run);
    assert.equal(landed, true, 'the removal waited for the write queued before it');
    assert.deepEqual(await recordFiles(run), [], 'neither the record nor a temp file remains');
    await write;
  });
