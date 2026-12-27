import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import type { EvalCase, EvalTrialStartParams } from '@farmslot/protocol';

import { proofInputFixture } from './first-output.test-support.js';
import {
  boundTrialStart,
  candidateWriteLease,
  trialCreateGuards,
  trialExecutionPolicy,
} from './trial-admission.js';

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

test('a no-recipe baseline needs the capsule that takes the harness away', () => {
  const none = { ...params, recipeLibraries: [] };
  assert.deepEqual(trialExecutionPolicy(none, evalCase('merged-pr'), undefined), {});
  for (const [request, kind] of [
    [{ ...none, isolation: 'exposed' as const }, 'merged-pr'],
    [none, 'git-ref'],
  ] as const)
    assert.throws(
      () => trialExecutionPolicy(request, evalCase(kind), undefined),
      /recipeLibraries \[\] needs isolation capsule/,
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
  // The fence answers before the caller's deadline, so its specific error is not masked.
  assert(open.storageWaitMs! > 0 && open.storageWaitMs! <= 59_000);
  const late = trialCreateGuards(Date.now() - 61_000, caller, () => calls.push('late'));
  assert.equal(late.storageWaitMs, 0);
  assert.throws(() => late.beforeCreate?.(), /no run was created/);
  assert.deepEqual(calls, ['inner']);
  const gone = trialCreateGuards(Date.now(), { ...caller, connected: () => false });
  assert.throws(() => gone.beforeCreate?.(), /caller disconnected/);
  assert.equal(trialCreateGuards(0, undefined).storageWaitMs, undefined);
});

test('a stalled admission answers at its deadline and can no longer create its run', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    let created = false;
    const start = boundTrialStart({ deadlineMs: 60_000, connected: () => true }, async (caller) => {
      const startedAt = Date.now();
      await stalled; // a slow template, source or input write before creation
      trialCreateGuards(startedAt, caller).beforeCreate?.();
      created = true;
    });
    const answered = assert.rejects(start, /no run was created/);
    mock.timers.tick(60_000);
    await answered;
    // The clock sits exactly at the deadline, so only the answered claim refuses creation.
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(created, false);
  } finally {
    mock.timers.reset();
  }
});

test('a run whose creation was claimed before the deadline is still returned', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let release!: () => void;
    const persisting = new Promise<void>((resolve) => (release = resolve));
    const start = boundTrialStart({ deadlineMs: 60_000, connected: () => true }, async (caller) => {
      trialCreateGuards(Date.now(), caller).beforeCreate?.();
      await persisting;
      return 'run';
    });
    mock.timers.tick(60_000);
    release();
    assert.equal(await start, 'run');
  } finally {
    mock.timers.reset();
  }
});

test('a native trial takes the capsule; a named native profile cannot', () => {
  const native = { ...params, transport: 'native' as const };
  assert.deepEqual(trialExecutionPolicy(native, evalCase('merged-pr'), undefined), {});
  assert.deepEqual(trialExecutionPolicy(native, evalCase('merged-pr'), proofInputFixture()), {});
  const profiled = {
    ...native,
    nativeProfile: {
      executionNodeId: 'local',
      runner: 'claude',
      profileId: 'work',
      accountContextId: 'account',
    },
  };
  for (const proof of [undefined, proofInputFixture()])
    assert.throws(
      () => trialExecutionPolicy(profiled, evalCase('merged-pr'), proof),
      /named native profile brings the operator's login/,
    );
  assert.deepEqual(
    trialExecutionPolicy({ ...profiled, isolation: 'exposed' }, evalCase('merged-pr'), undefined),
    { executionPolicy: 'normal-slot', exposed: true },
  );
});

test('a start answered with a timeout is refused its candidate writes when it resumes', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => (resume = resolve));
    let inner!: Promise<void>;
    let wrote = false;
    const start = boundTrialStart({ deadlineMs: 60_000, connected: () => true }, (caller) => {
      const lease = candidateWriteLease();
      inner = (async () => {
        await paused; // stalled before its first candidate write
        await lease.acquire('/candidate', caller);
        wrote = true;
      })().finally(lease.release);
      return inner;
    });
    const answered = assert.rejects(start, /no run was created/);
    mock.timers.tick(60_000);
    await answered;
    resume();
    await assert.rejects(inner, /no run was created/);
    assert.equal(wrote, false);
  } finally {
    mock.timers.reset();
  }
});

test('a write lease covers its directory under any symlink, also before it exists', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'write-lease-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'evals'));
  symlinkSync('evals', path.join(root, 'alias'));
  const [first, second] = [candidateWriteLease(), candidateWriteLease()];
  await first.acquire(path.join(root, 'evals/new'), undefined);
  let entered = false;
  const waiting = second.acquire(path.join(root, 'alias/new'), undefined).then(() => {
    entered = true;
  });
  await new Promise(setImmediate);
  assert.equal(entered, false);
  first.release();
  await waiting;
  second.release();
});
