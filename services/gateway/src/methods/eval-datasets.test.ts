import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  type EvalDatasetCaseInput,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateResult,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  type EvalDatasetUpdateResult,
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
const upsert = (datasetId: string, fields: Partial<EvalDatasetCaseInput>) =>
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

test('a list with cases holds what a read of each dataset does, and none unless asked', async () => {
  const list = async (params?: unknown) =>
    (await call<EvalDatasetListResult>(Methods.EVAL_DATASET_LIST, params)).datasets;
  await create({ datasetId: 'empty', label: 'Empty' });
  await create({ datasetId: 'full', label: 'Full' });
  await create({ datasetId: 'shares', label: 'Shares' });
  await create({ datasetId: 'other', label: 'Other', project: 'shop' });
  const third = await upsert('full', { problemStatement: 'Third by name.', caseId: 'z-first' });
  await upsert('full', {
    caseId: 'a-second',
    tags: ['holdout'],
    metadata: { split: 'holdout', jiraKey: 'SHOP-1' },
    candidateStrategies: [strategy('a')],
    referencePackagePath: path.join(store, 'no-package.json'),
  });
  await upsert('shares', { caseId: third.case.caseId, problemStatement: 'Third by name.' });

  const plain = await list();
  assert.equal(plain.length, 4);
  assert.ok(plain.every((entry) => !('cases' in entry)));
  assert.deepEqual(await list({ includeCases: false }), plain);

  const full = await list({ includeCases: true });
  assert.deepEqual(
    full.map(({ cases: _cases, ...summary }) => summary),
    plain,
    'the same datasets in the same order',
  );
  for (const { datasetId, cases, ...rest } of full) {
    assert.deepEqual(cases, (await get(datasetId)).cases, datasetId);
    assert.equal(cases?.length, rest.caseCount);
    assert.ok(!('references' in rest), 'operator-only references stay with eval.dataset.get');
  }
  assert.deepEqual(
    full.find(({ datasetId }) => datasetId === 'full')?.cases?.map(({ caseId }) => caseId),
    ['z-first', 'a-second'],
    'the order they were added in, not by id',
  );
  assert.deepEqual(
    (await list({ project: 'shop', includeCases: true })).map(({ datasetId, cases }) => [
      datasetId,
      cases,
    ]),
    [['other', []]],
  );

  // What a caller does to its answer never reaches the store.
  full.find(({ datasetId }) => datasetId === 'full')!.cases![0]!.label = 'changed';
  assert.notEqual((await get('full')).cases[0]?.label, 'changed');
  for (const includeCases of ['true', 1, null])
    await assert.rejects(list({ includeCases }), { code: 'EVAL_DATASET_INVALID' });
});

test('metadata edits made at once all last, through either dataset', async () => {
  await create({ datasetId: 'one', label: 'One' });
  await create({ datasetId: 'two', label: 'Two' });
  const { case: stored } = await upsert('one', { metadata: { split: 'dev', owner: 'cart' } });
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
    patch('one', { owner: '' }),
  ]);
  const [entry] = (await get('two')).cases;
  assert.deepEqual(entry?.metadata, { split: 'dev', jiraKey: 'SHOP-1', cohort: 'wave-3' });
  assert.equal(entry?.objectiveHash, stored.objectiveHash);
  assert.equal(entry?.problemStatement, stored.problemStatement);
  for (const refused of [{ prUrl: 'javascript:alert(1)' }, { split: 1 }, 'split', null])
    await assert.rejects(patch('one', refused), { code: 'EVAL_DATASET_INVALID' });
  assert.deepEqual((await get('one')).cases[0], entry);
});

test('datasets are tagged on creation and in place, by the rules of run tags', async () => {
  const update = (params: Record<string, unknown>) =>
    call<EvalDatasetUpdateResult>(Methods.EVAL_DATASET_UPDATE, { datasetId: 'wave', ...params });
  const { dataset: made } = await create({
    datasetId: 'wave',
    label: 'Wave',
    description: 'First wave',
    tags: ['  #Cart Flow ', 'cart-flow', 'Alpha!', '***'],
  });
  assert.deepEqual(made.tags, ['alpha', 'cart-flow']);
  await upsert('wave', {});

  const { dataset: retagged } = await update({ tags: ['Beta', 'beta'] });
  assert.deepEqual(retagged.tags, ['beta']);
  assert.deepEqual([retagged.label, retagged.description], ['Wave', 'First wave']);
  assert.equal(retagged.items.length, 1, 'the cases stay');
  assert.equal(retagged.createdAt, made.createdAt);
  // Two edits of different fields at once both last.
  await Promise.all([update({ label: 'Wave one' }), update({ description: '' })]);
  const reopened = new EvalDatasetStore(store);
  const [listed] = await reopened.list();
  assert.deepEqual(
    [listed?.label, listed?.description, listed?.tags, listed?.caseCount],
    ['Wave one', undefined, ['beta'], 1],
  );

  const file = path.join(store, 'manifests/wave.json');
  const before = await readFile(file, 'utf8');
  for (const refused of [{}, { label: ' ' }, { description: 1 }, { tags: 'beta' }, { tags: [1] }])
    await assert.rejects(update(refused), { code: 'EVAL_DATASET_INVALID' });
  await assert.rejects(update({ datasetId: 'missing', tags: [] }), {
    code: 'EVAL_DATASET_NOT_FOUND',
  });
  await assert.rejects(create({ label: 'Bad', tags: null }), { code: 'EVAL_DATASET_INVALID' });
  assert.equal(await readFile(file, 'utf8'), before);

  await update({ tags: [] });
  assert.doesNotMatch(await readFile(file, 'utf8'), /"tags"/, 'as a dataset nobody tagged');
  assert.equal((await new EvalDatasetStore(store).get('wave')).dataset.tags, undefined);
});

test('case tags and provenance edited at once both last, and only a given list replaces tags', async () => {
  await create({ datasetId: 'one', label: 'One' });
  await create({ datasetId: 'two', label: 'Two' });
  const { case: stored } = await upsert('one', { tags: ['Flaky', 'flaky'] });
  assert.deepEqual(stored.tags, ['flaky']);
  await upsert('two', {});
  const edit = (datasetId: string, change: Record<string, unknown>) =>
    call<EvalDatasetCaseUpsertResult>(Methods.EVAL_DATASET_CASE_UPSERT, {
      datasetId,
      case: {
        caseId: stored.caseId,
        taskProfile: stored.taskProfile,
        source: stored.source,
        objectiveHash: stored.objectiveHash,
      },
      ...change,
    });
  await Promise.all([
    edit('one', { metadataPatch: { jiraKey: 'SHOP-1' } }),
    edit('two', { tags: ['Wave 2', 'cart'] }),
    edit('one', { metadataPatch: { cohort: 'wave-3' } }),
  ]);
  const read = async () => (await new EvalDatasetStore(store).get('one')).cases[0];
  assert.deepEqual((await read())?.tags, ['cart', 'wave-2']);
  assert.deepEqual((await read())?.metadata, { jiraKey: 'SHOP-1', cohort: 'wave-3' });
  assert.equal((await read())?.problemStatement, stored.problemStatement);
  for (const tags of ['cart', [1], null])
    await assert.rejects(edit('one', { tags }), { code: 'EVAL_DATASET_INVALID' });
  const inCase = { taskProfile: stored.taskProfile, source: stored.source, tags: [1] };
  await assert.rejects(edit('one', { case: inCase }), { code: 'EVAL_DATASET_INVALID' });
  assert.deepEqual((await read())?.tags, ['cart', 'wave-2']);
  await edit('two', { tags: [] });
  assert.equal((await read())?.tags, undefined);
  assert.deepEqual((await read())?.metadata, { jiraKey: 'SHOP-1', cohort: 'wave-3' });
});

test('an edit that names a case by its id alone keeps what others changed meanwhile', async () => {
  await create({ datasetId: 'one', label: 'One' });
  await create({ datasetId: 'two', label: 'Two' });
  const pull = { kind: 'merged-pr' as const, repo: 'example/app', prNumber: 7 };
  const { case: seen } = await upsert('one', { source: { ...pull, title: 'Old title' } });
  const edit = (datasetId: string, change: Record<string, unknown>) =>
    call<EvalDatasetCaseUpsertResult>(Methods.EVAL_DATASET_CASE_UPSERT, {
      datasetId,
      case: { caseId: seen.caseId },
      ...change,
    });
  // Corrected after the editor was opened on `seen`.
  const source = { ...pull, title: 'New title', baseSha: 'a'.repeat(40) };
  await upsert('one', { source, label: 'Corrected' });
  await edit('one', { tags: ['cart'] });
  const { case: edited } = await edit('one', { metadataPatch: { jiraKey: 'SHOP-1' } });
  assert.deepEqual(edited.source, source);
  assert.deepEqual(
    [edited.label, edited.tags, edited.metadata, edited.problemStatement],
    ['Corrected', ['cart'], { jiraKey: 'SHOP-1' }, seen.problemStatement],
  );
  // It also lists a stored case in another dataset, as it stands.
  const shared = await edit('two', {});
  assert.equal(shared.outcome, 'reused');
  assert.deepEqual(shared.case.tags, ['cart']);

  await create({ datasetId: 'foreign', label: 'Foreign', project: 'other' });
  await assert.rejects(edit('foreign', {}), { code: 'EVAL_CASE_PROJECT_MISMATCH' });
  await assert.rejects(edit('one', { case: { caseId: 'missing' } }), {
    code: 'EVAL_CASE_NOT_FOUND',
  });
  for (const refused of [{}, { caseId: '../x' }, { caseId: seen.caseId, label: 'No source' }])
    await assert.rejects(edit('one', { case: refused }), { code: 'EVAL_DATASET_INVALID' });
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
