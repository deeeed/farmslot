import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { addCaseParams, collectTags, formatDatasetList } from './eval-dataset.js';

test('tags are repeated or comma-separated, and an empty one asks for none', () => {
  assert.deepEqual(collectTags('cart, wave 1', collectTags('flaky')), ['flaky', 'cart', ' wave 1']);
  assert.deepEqual(collectTags(''), []);
});

test('tags go beside the case, also with a case file, and only when given', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-eval-dataset-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'case.json');
  const fields = {
    source: { kind: 'merged-pr', repo: 'example/shop', prNumber: 7 },
    taskProfile: 'fix-bug',
    problemStatement: 'The price flickers.',
  };
  writeFileSync(file, JSON.stringify(fields));
  const plain = { datasetId: 'wave', case: fields };
  assert.deepEqual(addCaseParams({ dataset: 'wave', file }), plain);
  assert.deepEqual(addCaseParams({ dataset: 'wave', file, tag: ['cart'] }), {
    ...plain,
    tags: ['cart'],
  });
  assert.deepEqual(addCaseParams({ dataset: 'wave', file, tag: [] }), { ...plain, tags: [] });
  // A stored case is named by its id alone.
  assert.deepEqual(addCaseParams({ dataset: 'wave', caseId: 'price', tag: ['cart'] }), {
    datasetId: 'wave',
    case: { caseId: 'price' },
    tags: ['cart'],
  });
});

test('the list names the tags of a dataset', () => {
  const dataset = {
    version: 1 as const,
    kind: 'eval-dataset' as const,
    datasetId: 'wave',
    project: 'farm',
    label: 'Wave',
    createdAt: '',
    updatedAt: '',
    caseCount: 1,
  };
  assert.equal(
    formatDatasetList({ datasets: [{ ...dataset, tags: ['cart', 'flaky'] }, dataset] }),
    'wave  farm  1 case  Wave  #cart #flaky\nwave  farm  1 case  Wave\n',
  );
});
