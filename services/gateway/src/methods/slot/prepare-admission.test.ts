import assert from 'node:assert/strict';
import test from 'node:test';

import { readinessTarget } from './prepare-admission.js';

const sha = 'a'.repeat(40);

test('readiness checks the commit prepare will put the checkout on', () => {
  const branch = 'feat/work';
  const local = `refs/heads/${branch}`;
  // A fresh branch starts at the default branch, which the gate always checks.
  assert.equal(readinessTarget({ branch, forceNewBranch: true }, undefined), undefined);
  assert.equal(readinessTarget({}, undefined), undefined);
  assert.deepEqual(readinessTarget({ branch, forceNewBranch: true }, { blindBaseSha: sha }), {
    remoteRef: sha,
    required: true,
  });
  // A proof trial's blind base does not exist before isolation; its real commit does.
  assert.deepEqual(
    readinessTarget({ branch }, { blindBaseSha: sha, pinnedPrepareBaseSha: 'b'.repeat(40) }),
    { remoteRef: 'b'.repeat(40), required: true },
  );
  assert.deepEqual(readinessTarget({ branch }, { startRef: { requestedRef: sha } }), {
    remoteRef: sha,
    required: true,
  });
  assert.deepEqual(readinessTarget({ branch }, { startRef: { requestedRef: 'origin/next' } }), {
    remoteRef: 'refs/heads/next',
    required: true,
  });
  assert.deepEqual(
    readinessTarget({ branch, forceNewBranch: true }, { stackBase: { requestedRef: sha } }),
    { remoteRef: sha, required: true },
  );
  assert.deepEqual(readinessTarget({ branch }, { preserveBranch: true }), { localRef: local });
  assert.deepEqual(readinessTarget({ branch }, undefined), { remoteRef: local, localRef: local });
});
