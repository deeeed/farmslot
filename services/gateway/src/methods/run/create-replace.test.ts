// Proves run.create --replace end to end: archive only after a normalized, admitted plan.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunCreateParams } from '@farmslot/protocol';

import { createRun, deleteRun, getRun, getRunWithArchived, updateRun } from '../../runs/store.js';

import { runCreate } from './create.js';

process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';

const PROJECT = 'farmslot-farm';
const REPO = 'deeeed/farmslot';
const noopEmit = () => {};

function cleanup(t: test.TestContext, runId: string) {
  t.after(async () => {
    if (!getRun(runId)) return;
    updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(runId);
  });
}

function storedRun(t: test.TestContext, ticketOrPr: string, status: 'failed' | 'monitoring') {
  const run = createRun({ flowType: 'fix-bug', mode: 'autonomous', project: PROJECT, ticketOrPr });
  cleanup(t, run.id);
  return updateRun(run.id, { status });
}

function create(number: number, extra: Partial<RunCreateParams> = {}): RunCreateParams {
  return {
    flowType: 'fix-bug',
    project: PROJECT,
    mode: 'autonomous',
    replaceFailed: true,
    // The caller's URL form: planning normalizes it to `<repo>#<number>`.
    ticketOrPr: `https://github.com/${REPO}/issues/${number}`,
    ticketData: {
      source: 'github',
      title: 'Replace a failed run',
      description: 'The previous run failed.',
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
    ...extra,
  };
}

const archivedAt = async (runId: string) => (await getRunWithArchived(runId))?.archivedAt;
const ticket = (number: number) => `${REPO}#${number}`;
const number = () => 70_000 + Math.floor(Math.random() * 20_000);

test('--replace archives the failed run on the normalized ref, then creates', async (t) => {
  const n = number();
  const failed = storedRun(t, ticket(n), 'failed');

  const { run } = await runCreate(create(n), noopEmit);
  cleanup(t, run.id);

  assert.equal(run.ticketOrPr, ticket(n));
  assert.ok(await archivedAt(failed.id));
  assert.equal(getRun(failed.id), undefined);
});

test('--replace with an unsupported runner, model or effort refuses and archives nothing', async (t) => {
  const n = number();
  const failed = storedRun(t, ticket(n), 'failed');

  await assert.rejects(
    () => runCreate(create(n, { runner: 'claude', effort: 'not-an-effort' }), noopEmit),
    /does not support effort 'not-an-effort'/u,
  );
  assert.equal(await archivedAt(failed.id), undefined);
  assert.equal(getRun(failed.id)?.status, 'failed');
});

test('--replace refused by a record-build check, such as a non-slug domain, archives nothing', async (t) => {
  const n = number();
  const failed = storedRun(t, ticket(n), 'failed');

  await assert.rejects(
    () => runCreate(create(n, { domain: 'Mobile' }), noopEmit),
    /Invalid domain: Mobile/u,
  );
  assert.equal(await archivedAt(failed.id), undefined);
  assert.equal(getRun(failed.id)?.status, 'failed');
});

test('--replace refuses while a live run holds the ref and leaves it untouched', async (t) => {
  const n = number();
  const failed = storedRun(t, ticket(n), 'failed');
  const live = storedRun(t, ticket(n), 'monitoring');

  await assert.rejects(
    () => runCreate(create(n), noopEmit),
    new RegExp(
      `Cannot replace ${live.id.slice(0, 8)} .*only failed runs are replaced, and it is monitoring\\. Cancel it first\\.`,
    ),
  );
  assert.equal(await archivedAt(failed.id), undefined);
  assert.equal(getRun(live.id)?.status, 'monitoring');
});
