import assert from 'node:assert/strict';
import test from 'node:test';

import type { PoolConfig } from '../../src/contracts/config.js';
import {
  eligibleReviewWorkspacePools,
  isReviewCapacityRefusal,
  reviewWorkspaceCandidateMachines,
  reviewWorkspaceCapacityLabel,
  reviewWorkspaceMachinePools,
} from '../../src/contracts/review-workspace-pools.js';

function pool(machine: string, project: string, maxConcurrent?: number): PoolConfig {
  return {
    machine,
    project,
    host: 'localhost',
    sshUser: 'fixture',
    platform: 'cli',
    os: 'darwin',
    slots: [],
    ...(maxConcurrent === undefined ? {} : { reviewWorkspaces: { maxConcurrent } }),
  };
}

test('eligibility excludes disabled machines and lists host-default pools after explicit ones', () => {
  const pools = [
    pool('defaulted', 'app'),
    pool('disabled', 'app', 0),
    pool('configured', 'app', 3),
    pool('other-project', 'other', 2),
  ];
  assert.deepEqual(
    eligibleReviewWorkspacePools(pools, 'app').map((entry) => entry.machine),
    ['configured', 'defaulted'],
  );
  assert.deepEqual(
    eligibleReviewWorkspacePools(pools).map((entry) => entry.machine),
    ['configured', 'other-project', 'defaulted'],
  );
  assert.equal(reviewWorkspaceCapacityLabel(pools[0]), 'host default');
  assert.equal(reviewWorkspaceCapacityLabel(pools[2]), 'up to 3 reviews');
});

test('an explicit pool wins on its machine; several of one preference stay ambiguous', () => {
  const explicit = pool('mac', 'app', 2);
  assert.deepEqual(reviewWorkspaceMachinePools([pool('mac', 'app'), explicit], 'mac', 'app'), [
    explicit,
  ]);
  const ambiguous = [pool('mac', 'app'), pool('mac', 'app')];
  assert.equal(reviewWorkspaceMachinePools(ambiguous, 'mac', 'app').length, 2);
  assert.deepEqual(eligibleReviewWorkspacePools(ambiguous, 'app'), []);
});

test('a targeted request plans only its machine; capacity refusals are recognized by code', () => {
  const pools = [pool('a', 'app', 1), pool('b', 'app')];
  assert.deepEqual(
    reviewWorkspaceCandidateMachines(pools, {
      project: 'app',
      reviewWorkspaceTarget: { machine: 'z' },
    }),
    ['z'],
  );
  assert.deepEqual(reviewWorkspaceCandidateMachines(pools, { project: 'app' }), ['a', 'b']);
  assert.equal(
    isReviewCapacityRefusal(
      Object.assign(new Error('full'), { code: 'REVIEW_WORKSPACE_CAPACITY' }),
    ),
    true,
  );
  assert.equal(isReviewCapacityRefusal({ code: 'REVIEW_WORKSPACE_CAPACITY' }), false);
  assert.equal(isReviewCapacityRefusal(new Error('Review capacity is full')), false);
});
