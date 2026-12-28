import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  planRunFromHash,
  planRunHash,
  planWithoutRunHash,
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

test('closing or switching the run drops what was open inside it', () => {
  const plan = '#plan?tab=queue&projects=demo';
  const step = `${plan}&run=run-1&step=ci-pass&artifact=after.png`;
  assert.equal(planWithoutRunHash(step), plan);
  assert.equal(planRunHash('run-2', step), `${plan}&run=run-2`);
});

test('only a link to a run page names a run', () => {
  assert.equal(runIdFromRunHash('#run/run-1'), 'run-1');
  assert.equal(runIdFromRunHash('#run/run-1?projects=demo'), 'run-1');
  assert.equal(runIdFromRunHash('#runs/compare?a=1'), '');
  assert.equal(runIdFromRunHash('#run/run-1/workspace'), '');
  assert.equal(runIdFromRunHash(''), '');
});
