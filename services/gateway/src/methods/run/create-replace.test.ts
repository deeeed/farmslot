import assert from 'node:assert/strict';
import test from 'node:test';

import { createRun, deleteRun, getRun, getRunWithArchived, updateRun } from '../../runs/store.js';

import { archiveFailedRunsForReplace } from './create-replace.js';

const PROJECT = 'farmslot-farm';
const noopEmit = () => {};

function storedRun(t: test.TestContext, ticketOrPr: string, status: 'failed' | 'monitoring') {
  const run = createRun({ flowType: 'fix-bug', mode: 'autonomous', project: PROJECT, ticketOrPr });
  t.after(async () => {
    if (!getRun(run.id)) return;
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return updateRun(run.id, { status });
}

const create = (ticketOrPr: string, replaceFailed = true) =>
  ({ project: PROJECT, ticketOrPr, flowType: 'fix-bug', replaceFailed }) as const;

test('run create --replace archives the failed run on the PR and leaves other tickets alone', async (t) => {
  const pr = `owner/repo#${Date.now()}`;
  const failed = storedRun(t, pr, 'failed');
  const other = storedRun(t, `${pr}0`, 'failed');

  assert.deepEqual(await archiveFailedRunsForReplace(create(pr, false), noopEmit), []);
  assert.equal((await getRunWithArchived(failed.id))?.archivedAt, undefined);

  assert.deepEqual(await archiveFailedRunsForReplace(create(pr), noopEmit), [failed.id]);
  assert.ok((await getRunWithArchived(failed.id))?.archivedAt);
  assert.equal(getRun(failed.id), undefined);
  assert.equal((await getRunWithArchived(other.id))?.archivedAt, undefined);
});

test('run create --replace refuses, archiving nothing, while a live run holds the PR', async (t) => {
  const pr = `owner/repo#${Date.now()}`;
  const failed = storedRun(t, pr, 'failed');
  const live = storedRun(t, pr, 'monitoring');

  await assert.rejects(
    () => archiveFailedRunsForReplace(create(pr), noopEmit),
    new RegExp(
      `Cannot replace ${live.id.slice(0, 8)} .*only failed runs are replaced, and it is monitoring\\. Cancel it first\\.`,
    ),
  );
  assert.equal((await getRunWithArchived(failed.id))?.archivedAt, undefined);
  assert.equal(getRun(live.id)?.status, 'monitoring');
});
