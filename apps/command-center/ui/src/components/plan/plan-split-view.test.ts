import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  planRunFromHash,
  planRunFullHash,
  planRunHash,
  runIdFromRunHash,
} from './plan-split-view.js';

test('a run opens beside the plan without losing the plan view', () => {
  const plan = '#plan?tab=graph&projects=demo&graph=wg_1&view=dag&wgSort=title';
  const opened = planRunHash('run-1', plan);
  assert.equal(opened, `${plan}&run=run-1`);
  assert.equal(planRunFromHash(opened), 'run-1');
  assert.equal(planRunFromHash('#sessions?kind=run&run=run-1'), '');
  assert.equal(planRunHash('run-2', opened), `${plan}&run=run-2`);
  assert.equal(planRunHash('run-1', '#dev/work-graph'), '#run/run-1');
});

test('the full run page keeps the global filters and drops the plan view', () => {
  assert.equal(
    planRunFullHash(
      'run-1',
      '#plan?tab=queue&projects=demo&graph=wg_1&view=dag&layout=full&run=run-1',
    ),
    '#run/run-1?projects=demo',
  );
});

test('only a link to a run page names a run', () => {
  assert.equal(runIdFromRunHash('#run/run-1'), 'run-1');
  assert.equal(runIdFromRunHash('#run/run-1?projects=demo'), 'run-1');
  assert.equal(runIdFromRunHash('#runs/compare?a=1'), '');
  assert.equal(runIdFromRunHash('#run/run-1/workspace'), '');
  assert.equal(runIdFromRunHash(''), '');
});
