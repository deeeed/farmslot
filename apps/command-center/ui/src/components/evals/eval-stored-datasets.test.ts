import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReactiveControllerHost } from 'lit';

import type { EvalDatasetCase, EvalDatasetListEntry } from '@farmslot/protocol';

import { installFakeGateway } from '../../testing/fake-gateway.js';

const entry = (datasetId: string, updatedAt = '1'): EvalDatasetListEntry => ({
  version: 1,
  kind: 'eval-dataset',
  datasetId,
  project: 'farm',
  label: `Label ${datasetId}`,
  createdAt: '1',
  updatedAt,
  caseCount: 1,
});
const stored = (caseId: string): EvalDatasetCase => ({
  version: 1,
  kind: 'eval-case',
  caseId,
  project: 'farm',
  taskProfile: 'dev',
  source: { kind: 'prior-run', runId: caseId },
  objectiveHash: 'hash',
  createdAt: '1',
  updatedAt: '1',
  candidateStrategies: [],
});

test('listed cases need no read, and a list without them reads each dataset', async (t) => {
  const fake = installFakeGateway(t);
  const reads: string[] = [];
  fake.responseForRequest = ({ method, params }) => {
    if (method !== 'eval.dataset.get') return { payload: {} };
    const datasetId = String(Reflect.get(params as object, 'datasetId'));
    reads.push(datasetId);
    return { payload: { dataset: { ...entry(datasetId), items: [] }, cases: [stored('read')] } };
  };
  const { gateway } = await import('../../gateway-client.js');
  const { initState } = await import('../../state.js');
  const { disposeResourceCache } = await import('../../resource-cache.js');
  const { StoredDatasetsController } = await import('./eval-stored-datasets.js');
  fake.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  initState();
  await gateway.setAuthCredentials({ token: 'test-secret' });
  gateway.connect();
  await flush();
  // As Lit does for a connected host: a controller added later connects at once.
  const host: ReactiveControllerHost = {
    addController: (controller) => controller.hostConnected?.(),
    removeController() {},
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  const datasets = new StoredDatasetsController(host);

  const listed = [
    { ...entry('a'), cases: [stored('one')] },
    { ...entry('b'), cases: [] },
  ];
  datasets.sync(listed);
  await flush();
  assert.deepEqual(reads, []);
  assert.equal(datasets.unread, 0);
  assert.deepEqual(
    datasets.all.map(({ dataset, cases }) => [dataset.label, cases.map(({ caseId }) => caseId)]),
    [
      ['Label a', ['one']],
      ['Label b', []],
    ],
  );
  const held = datasets.get('a');
  datasets.sync(listed);
  assert.equal(datasets.get('a'), held, 'the same list keeps the same source for its counts');

  // An older gateway lists the same datasets without their cases.
  datasets.sync([entry('a'), entry('b')]);
  assert.equal(datasets.unread, 2);
  await flush();
  assert.deepEqual(reads, ['a', 'b']);
  assert.equal(datasets.unread, 0);
  assert.equal(datasets.get('b')?.cases[0]?.caseId, 'read');
  datasets.sync([entry('a'), entry('b', '2')]);
  await flush();
  assert.deepEqual(reads, ['a', 'b', 'b'], 'only the changed dataset is read again');

  // Updated since: the list is enough again, and a dataset it no longer names is forgotten.
  datasets.sync([{ ...entry('a', '3'), cases: [stored('two')] }]);
  await flush();
  assert.deepEqual(reads, ['a', 'b', 'b']);
  assert.equal(datasets.get('a')?.cases[0]?.caseId, 'two');
  assert.equal(datasets.get('b'), undefined);

  datasets.sync(undefined);
  assert.deepEqual(datasets.all, [], 'a list that is gone takes its cases with it');
});

test('a dataset is taken from whichever of the list and its own read is newer', async () => {
  const { newestStoredDataset } = await import('./eval-stored-datasets.js');
  const listed = { ...entry('a', '2'), cases: [stored('listed')] };
  const own = (updatedAt: string, datasetId = 'a') => ({
    dataset: { ...entry(datasetId, updatedAt), items: [] },
    cases: [stored('own')],
    references: { own: { headRef: 'fix' } },
  });
  const caseOf = (...args: Parameters<typeof newestStoredDataset>) =>
    newestStoredDataset(...args)?.cases[0]?.caseId;
  assert.equal(caseOf(listed, undefined), 'listed');
  assert.equal(caseOf(listed, own('1')), 'listed');
  assert.deepEqual(newestStoredDataset(listed, own('1'))?.references, own('1').references);
  assert.equal(caseOf(listed, own('2')), 'own');
  assert.equal(caseOf(listed, own('3')), 'own');
  assert.equal(caseOf(listed, own('3', 'b')), 'listed');
  assert.equal(caseOf(entry('a', '9'), own('1')), 'own', 'an older gateway lists no cases');
  assert.equal(caseOf(undefined, own('1')), 'own');
  assert.equal(caseOf(entry('a'), undefined), undefined);
});
