import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createViewStateContext,
  EVAL_LAUNCH_VIEW,
  evalLaunchReview,
  setEvalJudge,
} from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import {
  decodeEvalCockpitUrlState,
  encodeEvalCockpitUrlState,
  evalCockpitUrlStateFromHash,
  evalCockpitUrlStateHash,
} from './eval-cockpit-url-state.js';

test('eval cockpit URL state encodes and decodes filter state', () => {
  const state = {
    q: 'race condition',
    kind: 'merged-pr' as const,
    profile: 'fix-bug' as const,
    sort: 'date' as const,
    dir: 'desc' as const,
    picker: true,
  };

  const encoded = encodeEvalCockpitUrlState(state);

  assert.deepEqual(decodeEvalCockpitUrlState(encoded), state);
});

test('eval cockpit hash preserves unrelated params while writing state', () => {
  const next = evalCockpitUrlStateHash(
    { q: 'needle', kind: 'all', profile: 'all', sort: 'title', dir: 'asc' },
    '#evals?projects=web&machines=m1&state=old',
  );

  assert.ok(next);
  assert.match(next.hash, /^#evals\?/);
  const parsed = evalCockpitUrlStateFromHash(next.hash);
  assert.deepEqual(parsed?.state, {
    q: 'needle',
    kind: 'all',
    profile: 'all',
    sort: 'title',
    dir: 'asc',
  });
  assert.equal(new URLSearchParams(next.hash.split('?')[1]).get('projects'), 'web');
  assert.equal(new URLSearchParams(next.hash.split('?')[1]).get('machines'), 'm1');
});

test('eval cockpit URL state ignores invalid state and non-eval routes', () => {
  assert.equal(decodeEvalCockpitUrlState('not-valid-base64!'), null);
  assert.deepEqual(evalCockpitUrlStateFromHash('#evals?state=not-valid-base64!'), {
    encoded: 'not-valid-base64!',
    state: null,
  });
  assert.equal(evalCockpitUrlStateHash({ q: 'ignored' }, '#fleet?state=old'), null);
  assert.equal(evalCockpitUrlStateFromHash('#fleet?state=old'), null);
});

test('the skipped judge survives in the link and leaves no fix rounds', () => {
  let params = new URLSearchParams('evalRetries=3');
  const view = createViewStateContext({
    read: () => params,
    write: (next) => (params = next),
    subscribe: () => () => {},
  });
  assert.deepEqual(evalLaunchReview(view), { reviewMaxRetries: 3 });
  view.update((values) => setEvalJudge(values, 'off'));
  assert.equal(view.snapshot(), 'evalJudge=off');
  assert.ok(validViewRoute(`#evals?${view.snapshot()}`));
  params = new URLSearchParams(view.snapshot());
  assert.deepEqual(evalLaunchReview(view), { review: false, reviewMaxRetries: 0 });
  // An edited link cannot ask for both.
  view.set(EVAL_LAUNCH_VIEW.retries, '2');
  assert.deepEqual(evalLaunchReview(view), { review: false, reviewMaxRetries: 0 });
  view.update((values) => setEvalJudge(values, 'on'));
  assert.doesNotMatch(view.snapshot(), /evalJudge/);
});
