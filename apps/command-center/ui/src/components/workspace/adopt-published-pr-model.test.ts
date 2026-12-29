import assert from 'node:assert/strict';
import test from 'node:test';

import { adoptionRequest } from './adopt-published-pr-model.js';

const complete = {
  prUrl: ' https://github.com/acme/app/pull/12 ',
  headSha: 'A'.repeat(40),
  reason: ' Reviewed on GitHub ',
};

test('an adoption is sent only with a PR URL, a full SHA and a written reason', () => {
  assert.deepEqual(adoptionRequest('run-1', complete).params, {
    runId: 'run-1',
    prRef: 'https://github.com/acme/app/pull/12',
    headSha: 'A'.repeat(40),
    reason: 'Reviewed on GitHub',
    attestReviewedPublication: true,
  });
  for (const [patch, missing] of [
    [{ prUrl: 'acme/app#12' }, /pull request URL/],
    [{ headSha: 'abc1234' }, /40-character/],
    [{ reason: '  ' }, /why/],
  ] as const) {
    const request = adoptionRequest('run-1', { ...complete, ...patch });
    assert.equal(request.params, undefined);
    assert.match(request.missing ?? '', missing);
  }
});
