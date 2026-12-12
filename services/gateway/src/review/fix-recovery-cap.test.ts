import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import { isQualifyingReview } from '@farmslot/protocol';

import type { runNativeReviewAgent } from './native-review-agent.js';
import { recordedReviewRound } from './recorded-review-rounds.test-support.js';
import type { ReviewAgentResult } from './review-agent.js';
import { UncommittedReviewFixError } from './uncommitted-fix-error.js';

await import('../runtime/mock-pty.test-support.js');
const repo = await mkdtemp(path.join(os.tmpdir(), 'fix-recovery-cap-'));
after(() => rm(repo, { recursive: true, force: true }));
const project = 'fix-recovery-cap';
const projectJson = { task_dir: 'tasks', review: { enabled: true, max_retries: 2 } };
const taskDir = 'tasks/review';

// The slot is a local temp checkout and the project config is scripted. These
// mocks register before anything loads the review orchestrator.
const config = await import('../core/config.js');
const { makeVars } = await import('../runners/test-fixtures.js');
const vars = makeVars({ remoteRepo: repo, repo });
const reachedReviewPolicy = new Error('Reviewed interactive policy reached slot resolution');
let stopAfterReviewPolicy = false;
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadProjectVars: async () => ({ projectJson }),
    loadSlotVars: async () => {
      if (stopAfterReviewPolicy) throw reachedReviewPolicy;
      return vars;
    },
  },
});
// A legacy recovered re-review launched at loop 5 but recorded its verdict as loop 2.
let legacyLaunchAt: string | undefined;
// Every reviewer launch reaches the native reviewer; none may happen at the cap.
let reviewerLaunches = 0;
type NativeReviewInput = Parameters<typeof runNativeReviewAgent>[0];
let nativeReviewer = async (_input: NativeReviewInput): Promise<ReviewAgentResult> => ({
  verdict: 'pass',
  issues: [],
});
mock.module('./native-review-agent.js', {
  namedExports: {
    runNativeReviewAgent: async (input: NativeReviewInput) => {
      reviewerLaunches++;
      return nativeReviewer(input);
    },
  },
});

const snapshots = await import('./snapshots.js');
let capturedFixOverride: Awaited<ReturnType<typeof snapshots.captureFixDeltaSnapshot>> | undefined;
mock.module('./snapshots.js', {
  namedExports: {
    ...snapshots,
    captureFixDeltaSnapshot: (...args: Parameters<typeof snapshots.captureFixDeltaSnapshot>) =>
      capturedFixOverride
        ? Promise.resolve(capturedFixOverride)
        : snapshots.captureFixDeltaSnapshot(...args),
    captureCurrentReviewSnapshot: (
      ...args: Parameters<typeof snapshots.captureCurrentReviewSnapshot>
    ) =>
      capturedFixOverride
        ? Promise.resolve({
            snapshot: {
              source: 'local-git' as const,
              capturedAt: new Date().toISOString(),
              baseSha: 'c'.repeat(40),
              headSha: capturedFixOverride.snapshot.fixHeadSha ?? undefined,
              diffHash: 'fixed-contribution',
            },
          })
        : snapshots.captureCurrentReviewSnapshot(...args),
  },
});

const { executeReview } = await import('./orchestrator.js');
const { readReviewedInputs } = await import('./reviewed-inputs.js');
const {
  admitReviewRound,
  reviewAttemptPolicyRound,
  reviewLaunchStartedAt,
  reviewRoundAdmissionId,
  settleReviewRoundNoVerdict,
} = await import('./review-round-budget.js');
const { isLiveNativeReviewer, nativeReviewerContextPrefix } = await import('./review-agent.js');
const { claimWarmReviewerSession, registerWarmReviewerSession, resetWarmReviewerSessionsForTest } =
  await import('./session-mode.js');
const { rewriteStatusFile } = await import('../core/state.js');
const { REVIEW_FIX_CHECKLIST_TARGET, taskDirRelPath } =
  await import('../tasks/checklist-target.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { deleteTestRunIfPresent, makeReadyGatePackage } =
  await import('../run-engine/test-fixtures.js');
const {
  assertPublicationReviewPolicySatisfied,
  buildPublishGateReviewStatus,
  publicationReviewMatchesPreparedPackage,
  reviewFinalSnapshotMatchesPreparedPackage,
} = await import('../run-engine/gate-policy.js');

test('the real review owner honors an explicit interactive opt-in when automatic review is disabled', async (t) => {
  const run = createRun({
    project,
    flowType: 'dev',
    mode: 'interactive',
    devInteractiveProfile: 'reviewed',
    ticketOrPr: 'explicit-interactive-review',
    slotId: vars.slotId,
  });
  projectJson.review.enabled = false;
  stopAfterReviewPolicy = true;
  t.after(async () => {
    projectJson.review.enabled = true;
    stopAfterReviewPolicy = false;
    await deleteTestRunIfPresent(run.id);
  });
  // Stop before any runtime work; this still calls the production skip-policy boundary.
  await assert.rejects(
    executeReview(run.id, vars.slotId, { validationDepth: 'static-code' }),
    (error: unknown) => error === reachedReviewPolicy,
  );
});

async function recoveredFixAtCap(
  t: TestContext,
  fixSignal: Record<string, string>,
  atCap = true,
  changedArtifact:
    | false
    | 'pr-description.md'
    | 'report.md'
    | 'previous-attempt'
    | 'previous-context' = false,
) {
  const run = createRun({
    project,
    flowType: 'dev',
    mode: 'interactive',
    ticketOrPr: `CAP-RECOVERED-FIX-${fixSignal.status}`,
    runner: 'claude',
    slotId: vars.slotId,
  });
  const slotRow = (rows: Record<string, unknown>[]) =>
    rewriteStatusFile((current) => ({
      ...current,
      slots: [...(current?.slots ?? []).filter((entry) => entry.slot !== vars.slotId), ...rows],
    }));
  t.after(async () => {
    capturedFixOverride = undefined;
    legacyLaunchAt = undefined;
    resetWarmReviewerSessionsForTest();
    nativeReviewer = async () => ({ verdict: 'pass', issues: [] });
    await slotRow([]);
    await deleteTestRunIfPresent(run.id);
  });
  await slotRow([{ slot: vars.slotId, current_run_id: run.id }]);
  for (const reason of atCap ? ['timeout', 'invalid JSON', 'lost on restart'] : []) {
    await admitReviewRound(run.id, reason);
    await settleReviewRoundNoVerdict(run.id, reason, reason);
  }
  // The worker ended the delivered fix while the gateway was down.
  const checklist = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  const signal = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  await mkdir(path.join(repo, taskDir), { recursive: true });
  await writeFile(path.join(repo, checklist), '## Issues\n\n- **a.ts:1** — fix the finding\n');
  await writeFile(
    path.join(repo, signal),
    JSON.stringify({ ...fixSignal, timestamp: new Date().toISOString(), attemptId: 'fix-attempt' }),
  );
  updateRun(run.id, {
    status: 'reviewing',
    taskFile: path.join(config.getOrchestratorTaskRoot(project, projectJson), 'review', 'TASK.md'),
    ...(capturedFixOverride
      ? {
          engineState: {
            reviewInputsAtLaunch: 'known-inputs',
            publishGate: {
              reviews: [
                {
                  id: 'refusal-lineage',
                  source: 'pipeline' as const,
                  mode: 'cold' as const,
                  loopNumber: 1,
                  verdict: 'issues' as const,
                  unresolvedCount: 1,
                  issues: [{ file: 'a.ts', line: 1, description: 'fix the finding' }],
                  reviewerSessionId: 'original-reviewer',
                  session: {
                    mode: 'cold' as const,
                    continuity: 'fresh' as const,
                    reviewId: 'refusal-lineage',
                    sessionId: 'original-reviewer',
                    lastReviewedHeadSha: 'a'.repeat(40),
                  },
                  usage: {
                    runnerSessionId: 'original-reviewer',
                    source: 'runner-transcript' as const,
                    measuredAt: '2026-10-26T00:00:00Z',
                  },
                  attempts: [
                    {
                      mode: 'cold' as const,
                      loopNumber: legacyLaunchAt ? 2 : 1,
                      ...(legacyLaunchAt ? { startedAt: legacyLaunchAt } : {}),
                      verdict: 'issues' as const,
                      unresolvedCount: 1,
                      issues: [{ file: 'a.ts', line: 1, description: 'fix the finding' }],
                      artifactPaths: ['artifacts/original-review.json'],
                      reviewSnapshot: {
                        source: 'local-git' as const,
                        capturedAt: '2026-10-26T00:00:00Z',
                        baseSha: 'c'.repeat(40),
                        headSha: 'a'.repeat(40),
                      },
                    },
                  ],
                  reviewSnapshot: {
                    source: 'local-git' as const,
                    capturedAt: new Date().toISOString(),
                    baseSha: 'c'.repeat(40),
                    headSha: 'a'.repeat(40),
                  },
                },
              ],
            },
          },
        }
      : {}),
    agentContexts: [
      ...(legacyLaunchAt
        ? [
            {
              id: 'legacy-reviewer',
              role: 'review' as const,
              label: 'Reviewer',
              status: 'complete' as const,
              runId: run.id,
              slotId: vars.slotId,
              runner: 'claude',
              reviewId: 'refusal-lineage',
              reviewLoopNumber: 5,
              startedAt: legacyLaunchAt,
              updatedAt: legacyLaunchAt,
            },
          ]
        : []),
      {
        id: 'review-fix',
        role: 'review-fix',
        reviewFixAttempt: changedArtifact === 'previous-context' ? 1 : 2,
        label: 'Fix',
        status: 'working',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        taskFile: checklist,
        signalFile: signal,
        artifactScope: capturedFixOverride ? 'refusal-lineage' : null,
        signalAttemptId: 'fix-attempt',
        attemptStartedAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  });
  if (capturedFixOverride?.sourceLinesChanged === 0) {
    execFileSync('git', ['-C', repo, 'init', '-q']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'test: seed fingerprint',
    ]);
    const fingerprint = await readReviewedInputs(getRun(run.id)!);
    assert.ok(fingerprint);
    updateRun(run.id, {
      engineState: {
        ...getRun(run.id)!.engineState,
        reviewInputsAtLaunch: fingerprint.fingerprint,
        reviewFullInputsAtLaunch: fingerprint.fixFingerprint,
        reviewFixAttempt: 2,
        reviewFixInputsAtLaunch: {
          attempt: changedArtifact === 'previous-attempt' ? 1 : 2,
          fingerprint: fingerprint.fixFingerprint,
        },
      },
    });
  }
  if (changedArtifact === 'pr-description.md' || changedArtifact === 'report.md') {
    const description = path.join(repo, taskDir, 'artifacts', changedArtifact);
    await mkdir(path.dirname(description), { recursive: true });
    await writeFile(description, 'Corrected test-count claim\n');
  }
  const retainedScope = {
    runId: run.id,
    reviewId: 'refusal-lineage',
    familyId: run.id,
    project,
    ownerPrincipalId: null,
    transport: 'native' as const,
    taskDir,
    artifactScope: capturedFixOverride ? 'refusal-lineage' : null,
    runner: 'claude',
    model: 'opus',
    effort: null,
  };
  if (!atCap)
    registerWarmReviewerSession({
      ...retainedScope,
      contextId: 'prior-reviewer',
      windowName: '',
      slotId: vars.slotId,
      runnerSessionId: 'retained-reviewer',
      runnerSessionPath: null,
      lastLoopNumber: 1,
      lastReviewedHeadSha: 'a'.repeat(40),
    });
  const launchesBefore = reviewerLaunches;
  const result = await executeReview(run.id, vars.slotId, {
    reviewRunner: 'claude',
    validationDepth: 'static-code',
    reviewId: 'refusal-lineage',
    artifactScope: capturedFixOverride ? 'refusal-lineage' : null,
  });
  return { run, result, launches: reviewerLaunches - launchesBefore, retainedScope };
}

test('a fix recovered after a restart at the no-verdict cap is not re-reviewed automatically', async (t) => {
  const { run, result, launches } = await recoveredFixAtCap(t, { status: 'complete' });

  assert.equal(launches, 0, 'the recovered fix is not re-reviewed at the cap');
  assert.equal(result.verdict, 'issues');
  assert.match(result.reason ?? '', /^3\/3 reviewer attempts ended without a verdict/);
  assert.equal(result.feedbackSent, true);
  assert.equal(result.recoveryContinuationPending, false);
  assert.equal('maxRetriesExhausted' in result, false);
  assert.equal(
    getRun(run.id)!.agentContexts!.find((context) => context.id === 'review-fix')?.status,
    'complete',
  );
});

for (const sourceLinesChanged of [0]) {
  test(`a recovered completed ${sourceLinesChanged}-line fix applies the review limit`, async (t) => {
    capturedFixOverride = {
      snapshot: {
        source: 'local-git',
        capturedAt: new Date().toISOString(),
        fixBaseSha: 'a'.repeat(40),
        fixHeadSha: (sourceLinesChanged === 0 ? 'a' : 'b').repeat(40),
        diffStat: {
          files: sourceLinesChanged === 0 ? 0 : 1,
          additions: sourceLinesChanged,
          deletions: 0,
        },
      },
      artifactPaths: ['artifacts/fix-delta.diff'],
      sourceLinesChanged,
    };
    const { run, result, launches } = await recoveredFixAtCap(t, { status: 'complete' }, false);
    assert.equal(launches, 0);
    assert.equal(result.verdict, sourceLinesChanged === 0 ? 'issues' : 'pass');
    assert.equal(result.issues?.length, sourceLinesChanged === 0 ? 1 : 0);
    assert.equal(result.attempts?.length, sourceLinesChanged === 0 ? 1 : 2);
    assert.equal(result.attempts?.[0]?.verdict, 'issues');
    assert.equal(result.feedbackSent, true);
    assert.equal(result.recoveryContinuationPending, false);
    assert.equal(result.fixDelta?.source, 'local-git');
    assert.equal(result.reviewerSessionId, 'original-reviewer');
    assert.equal(result.usage?.runnerSessionId, 'original-reviewer');
    assert.deepEqual(
      result.attempts?.[0]?.artifactPaths,
      sourceLinesChanged === 0
        ? ['artifacts/original-review.json', 'artifacts/fix-delta.diff']
        : ['artifacts/original-review.json'],
    );
    const prepared = makeReadyGatePackage({
      headSha: capturedFixOverride.snapshot.fixHeadSha ?? undefined,
      reviewSnapshot: result.reviewSnapshot,
    });
    const gateReview = buildPublishGateReviewStatus({
      source: 'dispatch',
      priorReviewCount: 0,
      reviewId: 'refusal-lineage',
      reviewResult: result,
      requestedRunner: 'claude',
      reviewedPackage: prepared,
    });
    assert.equal(isQualifyingReview(gateReview), true);
    assert.equal(
      reviewFinalSnapshotMatchesPreparedPackage(gateReview, prepared),
      sourceLinesChanged > 0,
    );
    assert.equal(publicationReviewMatchesPreparedPackage(gateReview, prepared), true);
    const publication = () =>
      assertPublicationReviewPolicySatisfied(
        { ...run, engineState: { publishGate: { reviews: [gateReview] } } },
        prepared,
      );
    if (sourceLinesChanged === 0) assert.throws(publication, /requires passing reviews/);
    else assert.doesNotThrow(publication);
  });
}

// Recovery re-reads its findings from the checklist, which keeps no severity, so a small
// fix cannot show they were all minor or nit and goes to a real re-review.
test('a recovered completed 50-line fix without retained severities gets a real re-review', async (t) => {
  capturedFixOverride = {
    snapshot: {
      source: 'local-git',
      capturedAt: new Date().toISOString(),
      fixBaseSha: 'a'.repeat(40),
      fixHeadSha: 'b'.repeat(40),
      diffStat: { files: 1, additions: 50, deletions: 0 },
    },
    artifactPaths: ['artifacts/fix-delta.diff'],
    sourceLinesChanged: 50,
  };
  const { result, launches } = await recoveredFixAtCap(t, { status: 'complete' }, false);
  assert.equal(launches, 1);
  // The owning review's recorded round keeps its result links; it is not rebuilt.
  assert.deepEqual(result.attempts?.[0]?.artifactPaths, ['artifacts/original-review.json']);
  assert.deepEqual(
    result.attempts?.map((attempt) => [attempt.loopNumber, attempt.verdict]),
    [
      [1, 'issues'],
      [2, 'pass'],
    ],
  );
});

test('a recovered fix keeps a misnumbered legacy verdict once, matched by its launch', async (t) => {
  capturedFixOverride = {
    snapshot: {
      source: 'local-git',
      capturedAt: new Date().toISOString(),
      fixBaseSha: 'a'.repeat(40),
      fixHeadSha: 'b'.repeat(40),
      diffStat: { files: 1, additions: 50, deletions: 0 },
    },
    artifactPaths: ['artifacts/fix-delta.diff'],
    sourceLinesChanged: 50,
  };
  legacyLaunchAt = new Date(Date.now() - 120_000).toISOString();
  const { result, launches } = await recoveredFixAtCap(t, { status: 'complete' }, false);
  assert.equal(launches, 1);
  // The loop-2 record is the loop-5 launch's verdict: no synthetic loop-5 copy is added.
  assert.deepEqual(
    result.attempts?.map((attempt) => [attempt.loopNumber, attempt.verdict]),
    [
      [2, 'issues'],
      [6, 'pass'],
    ],
  );
  assert.deepEqual(result.attempts?.[0]?.artifactPaths, ['artifacts/original-review.json']);
});

for (const artifact of [
  'pr-description.md',
  'report.md',
  'previous-attempt',
  'previous-context',
] as const) {
  test(`a recovered ${artifact} fix gets a real re-review`, async (t) => {
    capturedFixOverride = {
      snapshot: {
        source: 'local-git',
        capturedAt: new Date().toISOString(),
        fixBaseSha: 'a'.repeat(40),
        fixHeadSha: 'a'.repeat(40),
        diffStat: { files: 0, additions: 0, deletions: 0 },
      },
      artifactPaths: ['artifacts/fix-delta.diff'],
      sourceLinesChanged: 0,
    };
    const { result, launches } = await recoveredFixAtCap(
      t,
      { status: 'complete', outcome: 'success', disposition: 'fixed' },
      false,
      artifact,
    );
    assert.equal(launches, 1);
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(result.issues, []);
    assert.equal(result.retryCount, 1);
    assert.equal(result.attempts?.at(-1)?.loopNumber, 2);
  });
}

test('a recovered fix the worker blocked keeps its block at the no-verdict cap', async (t) => {
  const { result, launches } = await recoveredFixAtCap(t, {
    status: 'blocked',
    reason: 'needs the staging credentials',
  });

  assert.equal(launches, 0);
  assert.equal(result.verdict, 'blocked');
  assert.match(
    result.reason ?? '',
    /^needs the staging credentials; 3\/3 reviewer attempts ended without a verdict/,
  );
  assert.equal(result.attempts?.at(-1)?.verdict, 'failed', 'the block stays authoritative');
  assert.equal(result.feedbackSent, true);
  assert.equal(result.recoveryContinuationPending, false);
});

for (const status of ['complete', 'blocked']) {
  test(`a recovered uncommitted ${status} fix stays blocked without a new review attempt`, async (t) => {
    const refusal = new UncommittedReviewFixError('a'.repeat(40), [' M a.ts']);
    nativeReviewer = async () => {
      throw refusal;
    };
    const { run, result, launches, retainedScope } = await recoveredFixAtCap(
      t,
      {
        status,
        reason: 'needs staging access',
      },
      false,
    );
    assert.equal(claimWarmReviewerSession(retainedScope)?.runnerSessionId, 'retained-reviewer');
    assert.equal(launches, 1, 'the native preflight refuses before admission');
    assert.equal(result.verdict, 'blocked');
    assert.equal(result.reason, status === 'blocked' ? 'needs staging access' : refusal.message);
    assert.equal(result.issues?.length, 1);
    assert.equal(result.attempts?.length, 1, 'only the prior review is retained');
    assert.equal(getRun(run.id)?.reviewRoundAdmissions?.length ?? 0, 0);
  });
}

test('a REVIEW re-entry with all rounds admitted reattaches to the running re-review', async (t) => {
  // TAT-4158 run 4237202e at 20:36Z: a restart re-entered REVIEW while the loop-2 re-review of
  // a recovered fix ran, with all five rounds admitted. A fresh first pass needed a sixth.
  const run = createRun({
    project,
    flowType: 'dev',
    mode: 'interactive',
    ticketOrPr: 'CAP-REENTRY-SPENT',
    runner: 'claude',
    slotId: vars.slotId,
  });
  const slotRow = (rows: Record<string, unknown>[]) =>
    rewriteStatusFile((current) => ({
      ...current,
      slots: [...(current?.slots ?? []).filter((entry) => entry.slot !== vars.slotId), ...rows],
    }));
  t.after(async () => {
    nativeReviewer = async () => ({ verdict: 'pass', issues: [] });
    await slotRow([]);
    await deleteTestRunIfPresent(run.id);
  });
  await slotRow([{ slot: vars.slotId, current_run_id: run.id }]);
  const generation = getRun(run.id)!.engineState?.generation ?? 0;
  const prefix = (loopNumber: number) =>
    nativeReviewerContextPrefix({
      runId: run.id,
      runner: 'claude',
      model: 'opus',
      generation,
      taskDir,
      artifactScope: null,
      loopNumber,
    });
  const pipeline = `pipeline-review-${run.id}`;
  const lineage2 = `${prefix(2)}-d0e601c0`;
  const running = `${prefix(2)}-85add757`;
  const runningSince = '2026-10-19T20:33:40.655Z';
  // The run's five receipts, as recorded: two first passes and three re-reviews.
  for (const [lineage, loop, at] of [
    [pipeline, 1, '2026-10-19T19:05:23.119Z'],
    [lineage2, 2, '2026-10-19T19:40:59.214Z'],
    [lineage2, 3, '2026-10-19T20:03:36.075Z'],
    [pipeline, 1, '2026-10-19T20:12:03.627Z'],
    [running, 2, runningSince],
  ] as const) {
    const id = reviewRoundAdmissionId(lineage, loop, at);
    if (lineage === running) await admitReviewRound(run.id, id);
    else await recordedReviewRound(run.id, id);
  }
  const checklist = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  updateRun(run.id, {
    status: 'reviewing',
    taskFile: path.join(config.getOrchestratorTaskRoot(project, projectJson), 'review', 'TASK.md'),
    agentContexts: [
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Fix',
        status: 'complete',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        taskFile: checklist,
        artifactScope: null,
      },
      {
        id: running,
        role: 'review',
        label: 'Claude reviewer',
        status: 'working',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        taskFile: `${taskDir}/REVIEW.${running}.md`,
        artifactScope: null,
        reviewLoopNumber: 2,
        reviewId: running,
        startedAt: runningSince,
      },
    ],
  });
  // The native agent's admission: a launch matching a running reviewer reuses its receipt.
  const launches: [number, string | null | undefined][] = [];
  nativeReviewer = async (input) => {
    launches.push([input.loopNumber, input.reviewId]);
    const live = getRun(run.id)!.agentContexts!.find((context) =>
      isLiveNativeReviewer(context, prefix(input.loopNumber)),
    );
    const lineage = input.reviewId?.trim() || live?.id || 'fresh-reviewer';
    await recordedReviewRound(
      run.id,
      reviewRoundAdmissionId(lineage, input.loopNumber, reviewLaunchStartedAt(live)),
    );
    return {
      verdict: 'issues',
      issues: [
        { file: 'src/order-book.tsx', line: 1, description: 'first finding' },
        { file: 'src/order-book.tsx', line: 2, description: 'second finding' },
      ],
    };
  };

  const result = await executeReview(run.id, vars.slotId, {
    reviewRunner: 'claude',
    model: 'opus',
    validationDepth: 'static-code',
  });

  assert.deepEqual(launches, [[2, running]], 'reattached at the running reviewer');
  assert.equal(result.verdict, 'issues');
  assert.equal(result.issues?.length, 2);
  assert.equal(result.retryCount, 1);
  assert.equal('maxRetriesExhausted' in result && result.maxRetriesExhausted, true);
  assert.match(result.reason ?? '', /The five review rounds are spent/);
});

test('a fix recovered after a restart is re-reviewed WARM in the pipeline lineage at its next loop', async (t) => {
  // TAT-4145 bda11b1a: the recovered re-review ran loop 2 in a new lineage, so it reviewed
  // the whole diff COLD. It continues the pipeline review that raised the findings instead.
  const run = createRun({
    project,
    flowType: 'dev',
    mode: 'interactive',
    ticketOrPr: 'RECOVERED-FIX-LINEAGE',
    runner: 'claude',
    slotId: vars.slotId,
  });
  const slotRow = (rows: Record<string, unknown>[]) =>
    rewriteStatusFile((current) => ({
      ...current,
      slots: [...(current?.slots ?? []).filter((entry) => entry.slot !== vars.slotId), ...rows],
    }));
  const inputs: NativeReviewInput[] = [];
  t.after(async () => {
    nativeReviewer = async () => ({ verdict: 'pass', issues: [] });
    await slotRow([]);
    await deleteTestRunIfPresent(run.id);
  });
  const recheckStartedAt = '2026-12-11T23:16:53.808Z';
  nativeReviewer = async (input) => {
    inputs.push(input);
    return { verdict: 'pass', issues: [], startedAt: recheckStartedAt };
  };
  await slotRow([{ slot: vars.slotId, current_run_id: run.id }]);
  const checklist = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  const signal = taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  await mkdir(path.join(repo, taskDir), { recursive: true });
  await writeFile(path.join(repo, checklist), '## Issues\n\n- **a.ts:1** — fix the finding\n');
  await writeFile(
    path.join(repo, signal),
    JSON.stringify({
      status: 'complete',
      timestamp: new Date().toISOString(),
      attemptId: 'fix-attempt',
    }),
  );
  const pipeline = `pipeline-review-${run.id}`;
  updateRun(run.id, {
    status: 'reviewing',
    taskFile: path.join(config.getOrchestratorTaskRoot(project, projectJson), 'review', 'TASK.md'),
    agentContexts: [
      {
        id: 'pipeline-reviewer',
        role: 'review',
        label: 'Claude reviewer',
        status: 'complete',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        artifactScope: null,
        reviewLoopNumber: 3,
        reviewId: pipeline,
      },
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Fix',
        status: 'working',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        taskFile: checklist,
        signalFile: signal,
        artifactScope: null,
        deliveryBaselineRef: 'reviewed-head',
        signalAttemptId: 'fix-attempt',
        attemptStartedAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  });

  const result = await executeReview(run.id, vars.slotId, {
    reviewRunner: 'claude',
    validationDepth: 'static-code',
  });

  assert.equal(result.verdict, 'pass');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]!.loopNumber, 4);
  assert.equal(inputs[0]!.mode, 'warm');
  assert.equal(inputs[0]!.reviewId, pipeline);
  assert.deepEqual(inputs[0]!.rereview, {
    lastReviewedHeadSha: 'reviewed-head',
    priorIssues: [{ file: 'a.ts', line: 1, description: 'fix the finding' }],
  });
  // The re-review is recorded at the loop it was launched and admitted at, not at
  // recoveredRetryCount + 1, so its policy round resolves from its admission.
  assert.deepEqual(
    result.attempts?.map((attempt) => [attempt.loopNumber, attempt.verdict]),
    [
      [3, 'issues'],
      [4, 'pass'],
    ],
  );
  const recheck = result.attempts!.at(-1)!;
  await recordedReviewRound(
    run.id,
    reviewRoundAdmissionId(pipeline, inputs[0]!.loopNumber, recheckStartedAt),
  );
  const status = { id: pipeline, ...recheck, attempts: result.attempts };
  assert.equal(reviewAttemptPolicyRound(getRun(run.id)!, status, recheck), 1);
});

test('a failed review through executeReview retires only its own lineage', async (t) => {
  // Its native reviewer already retires its own lineage; the review's own cleanup retired them all.
  const run = createRun({
    project,
    flowType: 'dev',
    mode: 'interactive',
    ticketOrPr: 'FAILED-REVIEW-LINEAGE',
    runner: 'claude',
    slotId: vars.slotId,
  });
  t.after(async () => {
    nativeReviewer = async () => ({ verdict: 'pass', issues: [] });
    resetWarmReviewerSessionsForTest();
    await deleteTestRunIfPresent(run.id);
  });
  updateRun(run.id, {
    status: 'reviewing',
    taskFile: path.join(config.getOrchestratorTaskRoot(project, projectJson), 'review', 'TASK.md'),
  });
  const retained = (reviewId: string) => ({
    runId: run.id,
    reviewId,
    familyId: run.familyId,
    project,
    ownerPrincipalId: null,
    transport: 'native' as const,
    taskDir,
    artifactScope: null,
    runner: 'claude',
    model: 'opus',
    effort: null,
    contextId: `${reviewId}-context`,
    windowName: reviewId,
    slotId: vars.slotId,
    runnerSessionId: `${reviewId}-session`,
    runnerSessionPath: null,
    lastLoopNumber: 1,
    lastReviewedHeadSha: 'reviewed',
  });
  registerWarmReviewerSession(retained('lineage-a'));
  registerWarmReviewerSession(retained('lineage-b'));
  nativeReviewer = async () => {
    throw new Error('the reviewer launch failed');
  };

  await assert.rejects(
    executeReview(run.id, vars.slotId, {
      reviewRunner: 'claude',
      model: 'opus',
      validationDepth: 'static-code',
      mode: 'cold',
      reviewId: 'lineage-a',
    }),
    /the reviewer launch failed/,
  );

  assert.equal(claimWarmReviewerSession(retained('lineage-a')), null);
  assert.equal(
    claimWarmReviewerSession(retained('lineage-b'))?.runnerSessionId,
    'lineage-b-session',
  );
});
