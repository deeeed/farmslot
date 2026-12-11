import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalCase, EvalTrialStartParams } from '@farmslot/protocol';

import { proofInputFixture } from './first-output.test-support.js';
import { trialCreateGuards, trialExecutionPolicy } from './trial-admission.js';

const params: EvalTrialStartParams = { project: 'p', experimentManifestPath: '/e.json', axes: {} };
const evalCase = (kind: 'merged-pr' | 'git-ref'): EvalCase => ({
  caseId: 'case',
  taskProfile: 'fix-bug',
  objectiveHash: 'o',
  referencePackageId: 'r',
  referencePackageHash: 'h',
  referencePackagePath: '/r.json',
  source:
    kind === 'merged-pr'
      ? { kind, repo: 'owner/repo', prNumber: 1 }
      : { kind, ref: 'main', baseSha: 'a'.repeat(40) },
});

test('merged PRs default to the capsule; other sources opt in or keep the normal slot', () => {
  assert.deepEqual(trialExecutionPolicy(params, evalCase('merged-pr'), undefined), {});
  assert.deepEqual(trialExecutionPolicy(params, evalCase('git-ref'), undefined), {
    executionPolicy: 'normal-slot',
  });
  assert.deepEqual(
    trialExecutionPolicy({ ...params, isolation: 'capsule' }, evalCase('git-ref'), undefined),
    {},
  );
  assert.deepEqual(
    trialExecutionPolicy({ ...params, isolation: 'exposed' }, evalCase('merged-pr'), undefined),
    { executionPolicy: 'normal-slot', exposed: true },
  );
});

test('proof trials keep their capsule and accept no isolation choice', () => {
  const input = proofInputFixture();
  assert.deepEqual(trialExecutionPolicy(params, evalCase('merged-pr'), input), {});
  assert.throws(
    () => trialExecutionPolicy({ ...params, isolation: 'exposed' }, evalCase('merged-pr'), input),
    /proof trials always run in the blind capsule/,
  );
});

test('the creation guard refuses once the deadline passed and runs the caller guard before it', () => {
  const calls: string[] = [];
  const caller = { deadlineMs: 60_000, connected: () => true };
  const open = trialCreateGuards(Date.now(), caller, () => calls.push('inner'));
  open.beforeCreate?.();
  assert.deepEqual(calls, ['inner']);
  assert(open.storageWaitMs! > 0 && open.storageWaitMs! <= 60_000);
  const late = trialCreateGuards(Date.now() - 61_000, caller, () => calls.push('late'));
  assert.equal(late.storageWaitMs, 0);
  assert.throws(() => late.beforeCreate?.(), /no run was created/);
  assert.deepEqual(calls, ['inner']);
  const gone = trialCreateGuards(Date.now(), { ...caller, connected: () => false });
  assert.throws(() => gone.beforeCreate?.(), /caller disconnected/);
  assert.equal(trialCreateGuards(0, undefined).storageWaitMs, undefined);
});
