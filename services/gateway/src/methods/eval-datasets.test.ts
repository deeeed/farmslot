import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateResult,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  Methods,
} from '@farmslot/protocol';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'eval-datasets-'));
process.env.FARMSLOT_RUNS_DIR = path.join(scratch, 'runs');
const { EvalDatasetStore } = await import('../evals/dataset-store.js');
const { routeRunMethod } = await import('../server/run-route.js');
after(() => rmSync(scratch, { recursive: true, force: true }));

let store = '';
let opened = 0;
beforeEach(() => {
  store = path.join(scratch, `store-${opened++}`);
  process.env.FARMSLOT_EVAL_DATASET_STORE_DIR = store;
});

async function call<T>(method: string, params: unknown): Promise<T> {
  const routed = await routeRunMethod(method, params, {
    callerConnected: () => true,
    emit: () => {},
    broadcast: () => {},
  });
  assert.ok(routed.handled, `${method} is routed`);
  return routed.value as T;
}
const create = (params: Record<string, unknown>) =>
  call<EvalDatasetCreateResult>(Methods.EVAL_DATASET_CREATE, { project: 'farm', ...params });
const upsert = (datasetId: string, fields: Partial<EvalDatasetCaseUpsertParams['case']>) =>
  call<EvalDatasetCaseUpsertResult>(Methods.EVAL_DATASET_CASE_UPSERT, {
    datasetId,
    case: {
      taskProfile: 'fix-bug',
      source: { kind: 'merged-pr', repo: 'example/app', prNumber: 7 },
      problemStatement: 'The price flickers.',
      ...fields,
    },
  });
const get = (datasetId: string) =>
  call<EvalDatasetGetResult>(Methods.EVAL_DATASET_GET, { datasetId });
const strategy = (fingerprint: string) => ({
  strategyId: fingerprint,
  candidateStrategyFingerprint: fingerprint,
  label: fingerprint,
});

test('two datasets share one stored case, and a fresh store reads the same data', async () => {
  await create({ datasetId: 'wave-1', label: 'Wave 1' });
  await create({ datasetId: 'wave-2', label: 'Wave 2' });
  const first = await upsert('wave-1', { candidateStrategies: [strategy('a')] });
  assert.equal(first.outcome, 'created');
  assert.equal(
    first.case.objectiveHash,
    createHash('sha256').update('The price flickers.').digest('hex'),
  );
  // The same work needs no case id: project, profile, source and objective find it.
  const second = await upsert('wave-2', { candidateStrategies: [strategy('b')] });
  assert.equal(second.outcome, 'reused');
  assert.equal(second.case.caseId, first.case.caseId);
  assert.deepEqual(readdirSync(path.join(store, 'cases')), [`${first.case.caseId}.json`]);

  // An edit through one dataset shows in the other, and strategies merge by fingerprint.
  assert.equal((await upsert('wave-1', { label: 'Price flicker' })).outcome, 'updated');
  const shared = await get('wave-2');
  assert.equal(shared.dataset.items[0]?.label, 'Price flicker');
  assert.deepEqual(
    shared.cases[0]?.candidateStrategies.map((entry) => entry.candidateStrategyFingerprint),
    ['a', 'b'],
  );

  const reopened = new EvalDatasetStore(store);
  // As a client receives it, where JSON has dropped undefined fields.
  const sent = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  assert.deepEqual(sent(await reopened.get('wave-2')), sent(shared));
  assert.deepEqual(
    (await reopened.list('farm')).map((entry) => [entry.datasetId, entry.caseCount]).sort(),
    [
      ['wave-1', 1],
      ['wave-2', 1],
    ],
  );
  assert.deepEqual(
    (await call<EvalDatasetListResult>(Methods.EVAL_DATASET_LIST, { project: 'other' })).datasets,
    [],
  );

  // A new dataset can start from stored cases.
  const seeded = await create({ label: 'Rerun', caseIds: [first.case.caseId] });
  assert.equal(seeded.dataset.items[0]?.datasetItemId, first.case.caseId);
});

test('metadata edits made at once all last, through either dataset', async () => {
  await create({ datasetId: 'one', label: 'One' });
  await create({ datasetId: 'two', label: 'Two' });
  const { case: stored } = await upsert('one', { metadata: { split: 'dev', domain: 'cart' } });
  await upsert('two', {});
  const patch = (datasetId: string, metadataPatch: unknown) =>
    call<EvalDatasetCaseUpsertResult>(Methods.EVAL_DATASET_CASE_UPSERT, {
      datasetId,
      case: {
        caseId: stored.caseId,
        taskProfile: stored.taskProfile,
        source: stored.source,
        objectiveHash: stored.objectiveHash,
      },
      metadataPatch,
    });
  await Promise.all([
    patch('one', { jiraKey: 'SHOP-1' }),
    patch('two', { cohort: 'wave-3' }),
    patch('one', { domain: '' }),
  ]);
  const [entry] = (await get('two')).cases;
  assert.deepEqual(entry?.metadata, { split: 'dev', jiraKey: 'SHOP-1', cohort: 'wave-3' });
  assert.equal(entry?.objectiveHash, stored.objectiveHash);
  assert.equal(entry?.problemStatement, stored.problemStatement);
  for (const refused of [{ prUrl: 'javascript:alert(1)' }, { split: 1 }, 'split', null])
    await assert.rejects(patch('one', refused), { code: 'EVAL_DATASET_INVALID' });
  assert.deepEqual((await get('one')).cases[0], entry);
});

test('a stored case never changes what it asks', async () => {
  await create({ datasetId: 'wave', label: 'Wave' });
  const { case: stored } = await upsert('wave', { caseId: 'price-flicker' });
  const before = await readFile(path.join(store, 'cases/price-flicker.json'), 'utf8');
  for (const change of [
    { caseId: 'price-flicker', problemStatement: 'Something else.' },
    { caseId: 'price-flicker', taskProfile: 'dev' as const },
    // Another id for the same work would split its trials between two cases.
    { caseId: 'price-flicker-copy' },
  ])
    await assert.rejects(upsert('wave', change), { code: 'EVAL_CASE_CONFLICT' });
  assert.equal(await readFile(path.join(store, 'cases/price-flicker.json'), 'utf8'), before);
  assert.equal((await get('wave')).cases[0]?.objectiveHash, stored.objectiveHash);

  await create({ datasetId: 'foreign', label: 'Foreign', project: 'other' });
  await assert.rejects(create({ label: 'Mixed', project: 'other', caseIds: ['price-flicker'] }), {
    code: 'EVAL_CASE_PROJECT_MISMATCH',
  });
  assert.equal((await upsert('foreign', {})).outcome, 'created', 'projects never share a case');
});

test('ids that differ only in letter case never share a file', async () => {
  await create({ datasetId: 'Wave', label: 'Wave' });
  await upsert('Wave', { caseId: 'Flicker' });
  await assert.rejects(create({ datasetId: 'wave', label: 'Other' }), {
    code: 'EVAL_DATASET_EXISTS',
  });
  await assert.rejects(upsert('Wave', { caseId: 'flicker', problemStatement: 'Other.' }), {
    code: 'EVAL_CASE_CONFLICT',
  });
  await assert.rejects(upsert('wave', {}), { code: 'EVAL_DATASET_NOT_FOUND' });
  await assert.rejects(create({ label: 'Seeded', caseIds: ['flicker'] }), {
    code: 'EVAL_CASE_NOT_FOUND',
  });
  const reopened = await new EvalDatasetStore(store).get('Wave');
  assert.deepEqual(
    reopened.cases.map((entry) => [entry.caseId, entry.problemStatement]),
    [['Flicker', 'The price flickers.']],
  );
});

test('concurrent upserts keep every case', async () => {
  await create({ datasetId: 'wave', label: 'Wave' });
  const statements = Array.from({ length: 12 }, (_, index) => `Problem ${index}`);
  await Promise.all(statements.map((problemStatement) => upsert('wave', { problemStatement })));
  const { cases } = await new EvalDatasetStore(store).get('wave');
  assert.deepEqual(cases.map((entry) => entry.problemStatement).sort(), [...statements].sort());
});

test('bad input is refused and writes nothing; a damaged record stops the store', async () => {
  await assert.rejects(create({ datasetId: '../escape', label: 'Bad' }), {
    code: 'EVAL_DATASET_INVALID',
  });
  await assert.rejects(create({ label: ' ' }), { code: 'EVAL_DATASET_INVALID' });
  await create({ datasetId: 'wave', label: 'Wave' });
  await assert.rejects(create({ datasetId: 'wave', label: 'Again' }), {
    code: 'EVAL_DATASET_EXISTS',
  });
  await assert.rejects(upsert('missing', {}), { code: 'EVAL_DATASET_NOT_FOUND' });
  await assert.rejects(upsert('wave', { caseId: '../../escape' }), {
    code: 'EVAL_DATASET_INVALID',
  });
  await assert.rejects(upsert('wave', { problemStatement: undefined }), {
    code: 'EVAL_DATASET_INVALID',
  });
  assert.deepEqual(readdirSync(store), ['manifests']);

  const { case: stored } = await upsert('wave', {});
  await writeFile(path.join(store, 'cases', `${stored.caseId}.json`), '{"version":1}');
  await assert.rejects(new EvalDatasetStore(store).get('wave'), {
    code: 'EVAL_DATASET_STORE_INVALID',
  });
});
