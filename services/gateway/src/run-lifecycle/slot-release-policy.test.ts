import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type ParkedRunCommits, type Run, type SlotWorkspace } from '@farmslot/protocol';

import { makeVars } from '../runners/test-fixtures.js';

import {
  buildCleanupReentryPatch,
  cleanupFailureBlocker,
  needsCancelledCheckoutReturn,
  resolveIdleReturnParkRunId,
  settleParkedBranch,
  shouldDeferCompleteSlotRelease,
  shouldKeepUnstartedParkedBranch,
} from './slot-release-policy.js';

const EVAL_EXPERIMENT = {
  experimentId: 'exp-1',
  experimentKey: 'exp-key-1',
  experimentManifestPath: '/tmp/exp/manifest.json',
  packagePath: '/tmp/exp/pkg',
  candidateStrategyFingerprint: 'fp-1',
  trialId: 'trial-1',
};

function makeRun(overrides: Partial<Run> = {}): Run {
  const flowType = overrides.flowType ?? 'dev';
  return {
    id: 'run-policy-1',
    familyId: 'family-policy-1',
    flowType,
    mode: 'autonomous',
    lane: 'production',
    project: 'example',
    ticketOrPr: 'PROJ-1',
    slotId: 'slot-1',
    branch: null,
    taskFile: null,
    status: 'failed',
    steps: [],
    decisions: [],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    metrics: { runner: 'codex', model: 'gpt-5.4', nudgeCount: 0 },
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<SlotWorkspace> = {}): SlotWorkspace {
  return {
    epoch: 1,
    currentRunId: 'run-park-1',
    cleanupRunId: null,
    handoffRunId: null,
    branch: 'feat/artifact-work',
    defaultBranch: 'main',
    headSha: 'abc123',
    dirtyFingerprint: '',
    recoveryId: null,
    observedAt: '2026-12-07T00:00:00.000Z',
    localDefaultSha: '000000',
    defaultFetchedAt: '2026-12-07T00:00:00.000Z',
    remoteDefaultSha: '000000',
    remoteObservedAt: '2026-12-07T00:00:00.000Z',
    behind: 0,
    remoteAdvanced: false,
    publication: 'unpushed',
    dirtyCount: 0,
    unpublishedCount: 1,
    ...overrides,
  };
}

test('shouldDeferCompleteSlotRelease defers autonomous artifact-only runs to terminal done', () => {
  assert.equal(
    shouldDeferCompleteSlotRelease(
      {
        flowType: 'dev',
        completionPolicy: 'artifact-only',
        lane: 'production',
        engineState: { evalExperiment: EVAL_EXPERIMENT },
      },
      true,
    ),
    true,
  );
  assert.equal(
    shouldDeferCompleteSlotRelease(
      { flowType: 'dev', completionPolicy: 'artifact-only', lane: 'comparison' },
      true,
    ),
    true,
  );
  assert.equal(
    shouldDeferCompleteSlotRelease(
      { flowType: 'dev', completionPolicy: 'artifact-only', lane: 'production' },
      true,
    ),
    false,
  );
  assert.equal(
    shouldDeferCompleteSlotRelease(
      { flowType: 'review-pr', completionPolicy: undefined, lane: 'production' },
      false,
    ),
    true,
  );
  assert.equal(
    shouldDeferCompleteSlotRelease(
      { flowType: 'dev', completionPolicy: 'default', lane: 'production' },
      false,
    ),
    false,
  );
});

test('buildCleanupReentryPatch and cleanupFailureBlocker handle finished-run cleanup hold re-entry', () => {
  assert.deepEqual(buildCleanupReentryPatch(true, 'run-done-1'), {
    agent: 'idle',
    current_run_id: 'run-done-1',
    cleanup_run_id: null,
    lifecycle: 'busy',
    phase: null,
    held_reason: null,
  });
  assert.deepEqual(buildCleanupReentryPatch(false, 'run-done-1'), { agent: 'idle' });

  assert.equal(
    cleanupFailureBlocker(false, false, 'dirty'),
    'Finished run checkout return failed: dirty',
  );
  assert.equal(
    cleanupFailureBlocker(true, false, 'dirty'),
    'Pre-worker checkout return failed: dirty',
  );
  assert.equal(
    cleanupFailureBlocker(false, true, 'dirty'),
    'Finished run checkout return failed: dirty',
  );
  assert.equal(
    needsCancelledCheckoutReturn(
      makeRun({ status: 'cancelled', steps: [{ name: 'prepare', status: 'running' }] }),
    ),
    true,
  );
  assert.equal(needsCancelledCheckoutReturn(makeRun({ status: 'cancelled', steps: [] })), false);
  assert.equal(
    needsCancelledCheckoutReturn(
      makeRun({ status: 'done', steps: [{ name: 'prepare', status: 'done' }] }),
    ),
    false,
  );
});

test('resolveIdleReturnParkRunId skips defaultBranch and matches branch owner or recorded head', () => {
  const owner = makeRun({
    id: 'run-park-1',
    status: 'done',
    branch: 'feat/artifact-work',
    worktreeHeadAtDispatch: '000000',
    completionPolicy: 'artifact-only',
    engineState: { evalExperiment: EVAL_EXPERIMENT },
  });
  const baseWorkspace = makeWorkspace();
  assert.equal(resolveIdleReturnParkRunId(owner, baseWorkspace, undefined), 'run-park-1');
  assert.equal(
    resolveIdleReturnParkRunId(owner, makeWorkspace({ currentRunId: null }), 'abc123'),
    'run-park-1',
  );
  assert.equal(
    resolveIdleReturnParkRunId(
      { ...owner, branch: 'main' },
      makeWorkspace({ branch: 'main' }),
      'abc123',
    ),
    undefined,
  );
});

test('shouldKeepUnstartedParkedBranch and settleParkedBranch keep branch only for unstarted unpublished non-done runs', async () => {
  const unstartedFailed = makeRun({ status: 'failed' });
  const doneRun = makeRun({ status: 'done' });
  const dispatchedRun = makeRun({ status: 'failed', worktreeHeadAtDispatch: 'deadbeef' });

  assert.equal(shouldKeepUnstartedParkedBranch(unstartedFailed, 'not_published'), true);
  assert.equal(shouldKeepUnstartedParkedBranch(unstartedFailed, 'published'), false);
  assert.equal(shouldKeepUnstartedParkedBranch(doneRun, 'not_published'), false);
  assert.equal(shouldKeepUnstartedParkedBranch(dispatchedRun, 'not_published'), false);

  const vars = makeVars({ slotId: 'slot-policy-1', remoteRepo: '/tmp/repo' });
  const parked: ParkedRunCommits = {
    slotId: 'slot-policy-1',
    branch: 'feat/unstarted-1',
    ref: 'refs/farmslot/parked/run-policy-1',
    commits: [],
    baseSha: '000000',
    headSha: 'abc123',
    parkedAt: '2026-12-07T00:00:00.000Z',
  };
  let droppedCalls = 0;
  const fakeExec = async () => {
    droppedCalls += 1;
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  const keptDetail = await settleParkedBranch(
    parked,
    unstartedFailed,
    vars,
    fakeExec,
    () => 'not_published',
  );
  assert.equal(droppedCalls, 0);
  assert.match(keptDetail, /kept branch feat\/unstarted-1 \(unstarted unpublished run\)/);

  const droppedDetail = await settleParkedBranch(
    parked,
    doneRun,
    vars,
    fakeExec,
    () => 'not_published',
  );
  assert.ok(droppedCalls > 0);
  assert.match(droppedDetail, /branch dropped/);
});
