import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createViewStateContext,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
  EVAL_BENCH_FILTERS,
  EVAL_BENCH_GROUP_BY,
  EVAL_BENCH_TAB,
  EVAL_BENCH_VIEW,
  EVAL_PACKAGE_GROUP,
  EVAL_PACKAGE_HARNESS,
} from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

test('benchmark choices use the shared context, preserve planner state and omit defaults', () => {
  let params = new URLSearchParams('state=planner&model=model-id&view=plan');
  const context = createViewStateContext({
    read: () => params,
    write: (next) => {
      params = next;
    },
    subscribe: () => () => {},
  });
  assert.equal(context.get(EVAL_BENCH_VIEW), 'plan');
  assert.equal(context.get(EVAL_BENCH_FILTERS.model), 'model-id');
  context.set(EVAL_BENCH_VIEW, 'results');
  context.set(EVAL_BENCH_FILTERS.problem, 'dev');
  assert.equal(params.has('view'), false);
  assert.equal(params.get('state'), 'planner');
  assert.equal(params.get('model'), 'model-id');
  context.set(EVAL_BENCH_FILTERS.model, '');
  assert.equal(params.has('model'), false);
  assert.equal(params.get('problem'), 'dev');
});

test('benchmark filter and planner choices survive the shared view-link contract', () => {
  assert.equal(
    validViewRoute('#evals?problem=dev&area=Core&size=medium&model=model-id&view=plan'),
    true,
  );
});

test('comparison selections, tab and file preserve order and survive the shared link contract', () => {
  const params = new URLSearchParams();
  EVAL_BENCH_COMPARE.write(params, ['second-trial', 'first-trial']);
  EVAL_BENCH_TAB.write(params, 'acceptance');
  EVAL_BENCH_FILE.write(params, 'src/example.ts');
  assert.deepEqual(EVAL_BENCH_COMPARE.read(params), ['second-trial', 'first-trial']);
  assert.equal(EVAL_BENCH_TAB.read(params), 'acceptance');
  assert.equal(EVAL_BENCH_FILE.read(params), 'src/example.ts');
  assert.equal(validViewRoute('#evals?' + params.toString()), true);
});

test('harness filter and groupBy choices survive the shared view-link contract and omit defaults', () => {
  const params = new URLSearchParams();
  EVAL_BENCH_FILTERS.harness.write(params, 'pi-farmslot-v1');
  EVAL_BENCH_GROUP_BY.write(params, 'harness-model');
  EVAL_PACKAGE_HARNESS.write(params, 'pi-stock');
  EVAL_PACKAGE_GROUP.write(params, 'harness-model');
  assert.equal(params.has('groupBy'), false);
  assert.equal(params.has('pkgGroup'), false);
  assert.equal(EVAL_BENCH_FILTERS.harness.read(params), 'pi-farmslot-v1');
  assert.equal(EVAL_PACKAGE_HARNESS.read(params), 'pi-stock');
  EVAL_BENCH_GROUP_BY.write(params, 'model');
  EVAL_PACKAGE_GROUP.write(params, 'model');
  assert.equal(params.get('groupBy'), 'model');
  assert.equal(params.get('pkgGroup'), 'model');
  assert.equal(validViewRoute('#evals?' + params.toString()), true);
});
