import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  operatorRunView,
  type Run,
  RUN_LIST_SUMMARY_REVISION,
  runListVersion as protocolRunListVersion,
  type RunStatus,
  trimRunForList,
} from '@farmslot/protocol';

import { runListVersion } from '../list-version.js';
import {
  archiveRun,
  createRun,
  deleteArchivedRun,
  discardUndurableRun,
  forgetArchivedRuns,
  getArchivedRuns,
  getRun,
  loadAllRuns,
  persistRunNow,
  runsDirectory,
} from '../store.js';

import { beginColdPeek, endColdPeek } from './cold-values.js';

const long = 'review output é ✓\n'.repeat(400);

/** A run with large values, written as a record and loaded the way a restart loads it. */
async function loadedRun(
  t: TestContext,
  status: RunStatus,
): Promise<{ run: Run; file: string; record: Run }> {
  const created = createRun({
    flowType: 'dev',
    project: 'example-cold',
    ticketOrPr: `COLD-${status}`,
  });
  const file = path.join(runsDirectory(), `${created.id}.json`);
  await persistRunNow(created);
  const record: Run = JSON.parse(await readFile(file, 'utf8'));
  const at = new Date(Date.parse(record.createdAt) + 3_600_000).toISOString();
  Object.assign(record, { status, completedAt: at, analyticsEmittedAt: at, error: long });
  record.steps[0].outputs = { report: { lines: [long] }, exitCode: 0 };
  record.decisions = [
    {
      id: 'gate',
      type: 'engine_review_posting',
      title: 'Gate',
      description: '',
      actions: [],
      createdAt: at,
      payload: {
        kind: 'review',
        prNumber: 1,
        repo: null,
        recommendation: 'COMMENT',
        reviewMd: long,
        lineComments: [],
      },
    },
  ];
  await discardUndurableRun(created.id);
  await mkdir(runsDirectory(), { recursive: true });
  await writeFile(file, JSON.stringify(record));
  await loadAllRuns();
  t.after(() => discardUndurableRun(created.id));
  return { run: getRun(created.id)!, file, record };
}

const isCold = (owner: object | undefined, key: string) =>
  Boolean(owner && Object.getOwnPropertyDescriptor(owner, key)?.get);

test('a finished run holds its large values compressed and reads the same as its record', async (t) => {
  const { run, file, record } = await loadedRun(t, 'done');
  assert.ok(isCold(run, 'error'));
  assert.ok(isCold(run.steps[0].outputs, 'report'));
  assert.ok(isCold(run.decisions[0].payload, 'reviewMd'));
  assert.equal(isCold(run.steps[0].outputs, 'exitCode'), false);

  const listed = {
    ...trimRunForList(operatorRunView(record)),
    summaryRows: RUN_LIST_SUMMARY_REVISION,
  };
  assert.equal(runListVersion(run), protocolRunListVersion(listed));
  await persistRunNow(run);
  assert.ok(isCold(run, 'error'), 'deriving the list row and writing the record keep it cold');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), record);

  // A reader holds the record past the removal of its file.
  await rm(file);
  assert.deepEqual(structuredClone(run), record);
});

test('a run still being worked on is held as it was parsed', async (t) => {
  const { run } = await loadedRun(t, 'blocked');
  assert.equal(isCold(run, 'error'), false);
  assert.equal(isCold(run.steps[0].outputs, 'report'), false);
});

test('an archived run that settled as blocked is held cold', async (t) => {
  const { run, file, record } = await loadedRun(t, 'blocked');
  const archive = path.join(runsDirectory(), 'archive');
  await mkdir(archive, { recursive: true });
  const archivedFile = path.join(archive, path.basename(file));
  t.after(() => rm(archivedFile, { force: true }));
  await writeFile(archivedFile, JSON.stringify(record));
  forgetArchivedRuns();
  const archived = (await getArchivedRuns()).find(({ id }) => id === run.id);
  assert.ok(isCold(archived, 'error'));
});

test('changing or replacing a cold value in place changes the run and its record', async (t) => {
  const { run, file } = await loadedRun(t, 'done');
  const outputs = run.steps[0].outputs as { report: { lines: string[] } };
  // What a peek decodes is its own copy; the next plain read is the run's.
  beginColdPeek();
  outputs.report.lines.push('peeked');
  endColdPeek();
  assert.equal(outputs.report.lines.length, 1);
  outputs.report.lines.push('added');
  run.error = 'replaced';
  assert.equal(outputs.report, outputs.report);

  await persistRunNow(run);
  const saved: Run = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.steps[0].outputs, { report: { lines: [long, 'added'] }, exitCode: 0 });
  assert.equal(saved.error, 'replaced');
});

test('an archived run is held cold and stays readable after its record is deleted', async (t) => {
  const { run, record } = await loadedRun(t, 'done');
  assert.equal(await archiveRun(run.id), true);
  forgetArchivedRuns();
  const archived = (await getArchivedRuns()).find(({ id }) => id === run.id);
  assert.ok(archived && isCold(archived, 'error'));
  assert.equal(await deleteArchivedRun(run.id), true);
  assert.equal(archived.error, long);
  assert.deepEqual(archived.steps, record.steps);
});
