import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import { type EvalArchivePurgeResult, Methods, type Run, type RunStatus } from '@farmslot/protocol';
import { decisionHistoryFile } from '@farmslot/run-bundle';

const runsDir = mkdtempSync(path.join(os.tmpdir(), 'eval-archive-purge-'));
process.env.FARMSLOT_RUNS_DIR = runsDir;
const {
  buildRunRecord,
  createRun,
  deleteRun,
  forgetArchivedRuns,
  getArchivedRuns,
  getRun,
  persistRunNow,
  updateRun,
} = await import('../runs/store.js');
const { routeRunMethod } = await import('../server/run-route.js');
after(() => rmSync(runsDir, { recursive: true, force: true }));

const archive = path.join(runsDir, 'archive');
const file = (id: string) => path.join(archive, `${id}.json`);
const evalExperiment = {
  experimentId: 'experiment',
  experimentKey: 'key',
  experimentManifestPath: '/unused/manifest.json',
  packagePath: '/unused/package.json',
  candidateStrategyFingerprint: 'fingerprint',
  trialId: 'trial',
};

function archived(status: RunStatus, overrides: Partial<Run> = {}): string {
  const record = buildRunRecord({ flowType: 'fix-bug', project: 'farm', ticketOrPr: 'EVAL-CASE' });
  const id = randomUUID();
  writeFileSync(
    file(id),
    JSON.stringify({
      ...record,
      lane: 'comparison',
      engineState: { evalExperiment },
      archivedAt: '2026-12-01T00:00:00.000Z',
      ...overrides,
      id,
      status,
    }),
  );
  return id;
}

beforeEach(() => {
  rmSync(archive, { recursive: true, force: true });
  mkdirSync(archive, { recursive: true });
  forgetArchivedRuns();
});

async function purge(params?: unknown): Promise<EvalArchivePurgeResult> {
  const routed = await routeRunMethod(Methods.EVAL_ARCHIVE_PURGE, params, {
    callerConnected: () => true,
    emit: () => {},
    broadcast: () => {},
  });
  assert.ok(routed.handled);
  return routed.value as EvalArchivePurgeResult;
}
const ids = (result: EvalArchivePurgeResult) => result.runs.map((run) => run.runId).sort();
const cachedIds = async () => (await getArchivedRuns()).map((run) => run.id).sort();

test('a purge reports by default and deletes only unfinished eval runs when executed', async () => {
  const unfinished = (['failed', 'cancelled', 'blocked'] as const).map((s) => archived(s)).sort();
  const kept = [
    archived('done'),
    archived('failed', { engineState: undefined }),
    // Neither a stray experiment field nor the comparison lane alone makes a trial.
    archived('failed', { lane: 'production' }),
    archived('failed', { lane: 'validation' }),
    archived('failed', {
      engineState: { evalExperiment: { ...evalExperiment, experimentId: '' } },
    }),
    archived('failed', { engineState: { evalExperiment: { ...evalExperiment, trialId: ' ' } } }),
    // An archived record with an unexpected status is never eligible.
    archived('monitoring'),
  ].sort();
  const all = [...unfinished, ...kept].sort();

  for (const params of [undefined, {}, { execute: false }]) {
    const report = await purge(params);
    assert.equal(report.executed, false);
    assert.deepEqual(ids(report), unfinished);
    assert.equal(readdirSync(archive).length, all.length, 'a dry run deletes nothing');
  }
  assert.deepEqual(await cachedIds(), all);

  const done = await purge({ execute: true });
  assert.equal(done.executed, true);
  assert.deepEqual(ids(done), unfinished);
  assert.deepEqual(
    readdirSync(archive).sort(),
    kept.map((id) => `${id}.json`),
  );
  assert.deepEqual(await cachedIds(), kept, 'deleted runs leave the cache');
  assert.deepEqual(ids(await purge({ execute: true })), []);
});

test('a purge drops only the deleted runs from the cache and does not rescan the archive', async () => {
  const failed = archived('failed');
  const done = archived('done');
  assert.equal((await getArchivedRuns()).length, 2);
  const unseen = archived('done');
  await purge({ execute: true });
  assert.deepEqual(await cachedIds(), [done]);
  assert.equal(existsSync(file(failed)), false);
  assert.equal(existsSync(file(unseen)), true);
});

test('filters narrow a purge, and a named run that must stay is explained', async () => {
  const mine = archived('failed');
  const other = archived('failed', { project: 'other' });
  const done = archived('done');
  assert.deepEqual(ids(await purge({ project: 'other' })), [other]);
  const named = await purge({ execute: true, runIds: [mine, done, 'gone'] });
  assert.deepEqual(ids(named), [mine]);
  assert.deepEqual(named.skipped, [
    { runId: 'gone', reason: 'not in the archive' },
    { runId: done, reason: 'status is done' },
  ]);
  assert.deepEqual(await cachedIds(), [done, other].sort());
});

test('a live run, in memory or only on disk, keeps its archive copy', async (t) => {
  const live = createRun({ flowType: 'fix-bug', project: 'farm', ticketOrPr: 'EVAL-LIVE' });
  updateRun(live.id, { status: 'monitoring', lane: 'comparison', engineState: { evalExperiment } });
  await persistRunNow(getRun(live.id)!);
  t.after(async () => {
    updateRun(live.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(live.id);
  });
  const stale = JSON.stringify({ ...getRun(live.id)!, status: 'failed' });
  writeFileSync(file(live.id), stale);
  const onDisk = archived('failed');
  writeFileSync(path.join(runsDir, `${onDisk}.json`), '{}');
  t.after(() => rmSync(path.join(runsDir, `${onDisk}.json`), { force: true }));

  for (const execute of [false, true]) {
    const result = await purge({ execute });
    assert.deepEqual(result.runs, []);
    assert.deepEqual(
      result.skipped.map(({ reason }) => reason),
      ['a live run has this id', 'a live run has this id'],
    );
  }
  assert.ok(existsSync(file(live.id)) && existsSync(file(onDisk)));
  assert.equal(getRun(live.id)?.status, 'monitoring');
});

test('a record that finished after it was cached is read again and kept', async () => {
  const id = archived('failed');
  await getArchivedRuns();
  const record = buildRunRecord({ flowType: 'fix-bug', project: 'farm', ticketOrPr: 'EVAL-CASE' });
  writeFileSync(
    file(id),
    JSON.stringify({
      ...record,
      id,
      status: 'done',
      lane: 'comparison',
      engineState: { evalExperiment },
    }),
  );
  const result = await purge({ execute: true });
  assert.deepEqual(result.runs, []);
  assert.deepEqual(result.skipped, [{ runId: id, reason: 'status is done' }]);
  assert.ok(existsSync(file(id)));
});

test('a run whose side files cannot be deleted is still reported as purged', async () => {
  const id = archived('failed');
  // A directory where the decision history file belongs makes its removal fail.
  mkdirSync(decisionHistoryFile(file(id)));
  const result = await purge({ execute: true });
  assert.deepEqual([ids(result), result.skipped], [[id], []]);
  assert.ok(result.runs[0]?.cleanupError);
  assert.equal(existsSync(file(id)), false);
  assert.deepEqual(await cachedIds(), [], 'no reader sees a run whose record is gone');
});

test('a record with malformed experiment ids is kept and does not stop the purge', async () => {
  const failed = [archived('failed'), archived('failed')].sort();
  const malformed = archived('failed');
  const record = JSON.parse(readFileSync(file(malformed), 'utf8'));
  record.engineState.evalExperiment.trialId = 7;
  writeFileSync(file(malformed), JSON.stringify(record));
  assert.deepEqual(ids(await purge({ execute: true })), failed);
  assert.deepEqual(await cachedIds(), [malformed]);
});

test('a mistyped purge request is refused before anything is read', async () => {
  const id = archived('failed');
  for (const params of [
    { execute: 'true' },
    { execute: true, projects: 'farm' },
    { execute: true, project: '' },
    { execute: true, runIds: id },
    { execute: true, runIds: [''] },
  ])
    await assert.rejects(purge(params), { code: 'EVAL_ARCHIVE_PURGE_INVALID' });
  assert.ok(existsSync(file(id)));
});
