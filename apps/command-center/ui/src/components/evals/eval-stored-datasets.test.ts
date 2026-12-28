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
  fake.responseForRequest = ({ method, params }) => {
    if (method !== 'eval.dataset.get') return { payload: {} };
    const datasetId = String(Reflect.get(params as object, 'datasetId'));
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
  const reads = () =>
    fake.sockets
      .flatMap(({ sent }) => sent)
      .flatMap(({ method, params }) =>
        method === 'eval.dataset.get' ? [Reflect.get(params as object, 'datasetId')] : [],
      );
  const datasets = new StoredDatasetsController(host);

  const listed = [
    { ...entry('a'), cases: [stored('one')] },
    { ...entry('b'), cases: [] },
  ];
  datasets.sync(listed);
  await flush();
  assert.deepEqual(reads(), []);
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
  assert.deepEqual(reads(), ['a', 'b']);
  assert.equal(datasets.unread, 0);
  assert.equal(datasets.get('b')?.cases[0]?.caseId, 'read');
  datasets.sync([entry('a'), entry('b', '2')]);
  await flush();
  assert.deepEqual(reads(), ['a', 'b', 'b'], 'only the changed dataset is read again');

  // Updated since: the list is enough again, and a dataset it no longer names is forgotten.
  datasets.sync([{ ...entry('a', '3'), cases: [stored('two')] }]);
  await flush();
  assert.deepEqual(reads(), ['a', 'b', 'b']);
  assert.equal(datasets.get('a')?.cases[0]?.caseId, 'two');
  assert.equal(datasets.get('b'), undefined);
});
