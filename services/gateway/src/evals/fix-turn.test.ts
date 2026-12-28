// The opted-in fix turn on a real checkout, run store and review entry.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import type { AgentContext, ReviewIssue } from '@farmslot/protocol';

import type { ReviewResult } from '../review/orchestrator.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'eval-fix-turn-'));
after(() => rm(root, { recursive: true, force: true }));
const repo = path.join(root, 'repo');
const project = 'fix-turn-project';
const slotId = 'fix-turn-slot';
const projectJson = {
  name: project,
  task_dir: 'tasks',
  review: { enabled: true, max_retries: 3 },
};
await mkdir(repo);
await mkdir(path.join(root, 'pool'));
await mkdir(path.join(root, 'projects', project), { recursive: true });
await writeFile(path.join(root, 'projects', project, 'project.json'), JSON.stringify(projectJson));
await writeFile(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    schema_version: 2,
    machine: os.hostname(),
    project,
    platform: 'cli',
    os: process.platform,
    host: 'localhost',
    ssh_user: os.userInfo().username,
    slots: [{ id: slotId, enabled: true, repo, session: slotId, resources: {} }],
  }),
);
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'fix-turn-status.json');

await import('../runtime/mock-pty.test-support.js');
const { executeReview, runReviewRetryLoop } = await import('../review/orchestrator.js');
const { PRODUCTION_DEPS } = await import('../review/orchestrator/retry-deps.js');
const { loadSlotVars } = await import('../core/config.js');
const { getOrchestratorTaskRoot } = await import('../core/config.js');
const { rewriteStatusFile } = await import('../core/state.js');
const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
const { gatewayDrainStatus } = await import('../core/gateway-drain.js');
const { withStepDrainAdmission } = await import('../run-engine/drain-admission.js');
const { awaitReviewFixSignal } = await import('../run-engine/review-fix-wait.js');
const { unwatchContext } = await import('../tasks/watcher.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { firstOutputFixture } = await import('./first-output.test-support.js');
const {
  admitEvalFixRound,
  EVAL_REVIEW_SCOPE,
  FIX_TURN_INTERRUPTED,
  FIX_TURN_LOST,
  FIX_TURN_SKIPPED,
  runEvalFixTurn,
} = await import('./fix-turn.js');
const { mentionsReference } = await import('./worker-isolation.js');
const { FINAL_OUTPUT_DIFF_COPY } = await import('./output-diff-files.js');
const { readEvalJudgeReceipt, recordEvalJudgeResult } = await import('./judge.js');
const { freezeEvalFirstOutputPackage, sha256Text } = await import('./package-store.js');

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', repo, ...args],
    { encoding: 'utf8' },
  ).trim();
git('init', '-q', '-b', 'main');
// As in a project checkout: the task directory is not part of any diff.
await writeFile(path.join(repo, '.git/info/exclude'), 'tasks/\n');
await writeFile(path.join(repo, 'value.ts'), 'export const value = 0;\n');
git('add', '.');
git('-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'test: seed');
const baseSha = git('rev-parse', 'HEAD');
const finding: ReviewIssue = {
  file: 'value.ts',
  line: 1,
  description: 'Incorrect value',
  severity: 'major',
};

const second: ReviewIssue = { ...finding, line: 2, description: 'Second finding' };
const verdictsOf = (result: ReviewResult) => result.attempts?.map(({ verdict }) => verdict);

/** A trial whose first output is frozen and judged `issues`. */
async function judgedTrial(t: TestContext, reviewMaxRetries?: number) {
  const run = createRun({ flowType: 'dev', project, ticketOrPr: 'FIX-TURN', slotId });
  const trialRoot = await mkdtemp(path.join(root, 'trial-'));
  t.after(async () => {
    git('checkout', '-q', '--', '.');
    await deleteTestRunIfPresent(run.id);
  });
  await rewriteStatusFile(() => ({
    slots: [{ slot: slotId, project, current_run_id: run.id, slot_epoch: 1, phase: 'working' }],
  }));
  const fixture = await firstOutputFixture(trialRoot, getRun(run.id)!);
  // The project's task root owns the task file, as after a real dispatch.
  const taskRoot = getOrchestratorTaskRoot(project, projectJson);
  const taskDir = path.join(taskRoot, path.basename(trialRoot));
  await mkdir(taskRoot, { recursive: true });
  await rename(path.dirname(fixture.taskFile!), taskDir);
  const link = fixture.engineState!.evalExperiment!;
  const blind = link.blind!;
  delete blind.isolation;
  blind.executionPolicy = 'normal-slot';
  blind.baseSha = baseSha;
  blind.firstOutput!.headSha = baseSha;
  blind.firstOutput!.diff = { ...blind.firstOutput!.diff, baseSha, headSha: baseSha };
  if (reviewMaxRetries) link.reviewMaxRetries = reviewMaxRetries;
  updateRun(run.id, {
    engineState: fixture.engineState,
    taskFile: path.join(taskDir, 'TASK.md'),
    completionPolicy: 'artifact-only',
    lane: 'comparison',
    startRef: { requestedRef: baseSha, resolvedSha: baseSha, source: { kind: 'manual' } },
    status: 'reviewing',
  });
  await freezeEvalFirstOutputPackage(getRun(run.id)!, {});
  const first: ReviewResult = {
    verdict: 'issues',
    issues: [finding],
    retryCount: 0,
    maxRetries: 0,
    mode: 'cold',
    reviewId: `eval-first-output-${run.id}`,
    validationDepth: 'static-code',
    runner: 'claude',
    model: 'opus',
    effort: null,
    reviewSnapshot: {
      source: 'local-git',
      baseSha,
      headSha: baseSha,
      capturedAt: blind.firstOutput!.capturedAt,
      diffHash: blind.firstOutput!.diffSha256,
    },
    attempts: [
      { loopNumber: 1, mode: 'cold', verdict: 'issues', issues: [finding], unresolvedCount: 1 },
    ],
  };
  await recordEvalJudgeResult(getRun(run.id)!, first);
  const blindNow = () => getRun(run.id)!.engineState!.evalExperiment!.blind!;
  return { runId: run.id, first, gatewayDir: path.dirname(link.packagePath), blindNow };
}

function recordFixContext(runId: string, status: AgentContext['status']) {
  const now = new Date().toISOString();
  updateRun(runId, {
    agentContexts: [
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Fix',
        status,
        runId,
        slotId,
        artifactScope: EVAL_REVIEW_SCOPE,
        attemptStartedAt: now,
        updatedAt: now,
      },
    ],
  });
}

test('an opted-in trial records its post-fix output beside the untouched first output', async (t) => {
  const { runId, first, gatewayDir, blindNow } = await judgedTrial(t, 1);
  const frozen = structuredClone(blindNow().firstOutput);
  const receipt = await readFile(path.join(gatewayDir, 'first-output-judge.json'), 'utf8');
  let turns = 0;
  const turn = async (): Promise<ReviewResult> => {
    turns++;
    await writeFile(path.join(repo, 'value.ts'), 'export const value = 42;\n');
    recordFixContext(runId, 'complete');
    return {
      ...first,
      verdict: 'pass',
      issues: [],
      retryCount: 1,
      attempts: [
        ...first.attempts!,
        { loopNumber: 2, mode: 'warm', verdict: 'pass', issues: [], unresolvedCount: 0 },
      ],
    };
  };
  const result = await runEvalFixTurn(runId, first, turn);
  assert.equal(result.verdict, 'pass');
  assert.equal(result.retryCount, 1);
  assert.deepEqual(
    result.attempts?.map(({ verdict }) => verdict),
    ['issues', 'pass'],
  );
  const { fixTurn, firstOutput } = blindNow();
  assert.deepEqual(firstOutput, frozen);
  const finalDiff = await readFile(path.join(gatewayDir, 'final-output.diff'), 'utf8');
  assert.match(finalDiff, /\+export const value = 42;/);
  assert.equal(fixTurn?.finalOutput?.diffSha256, sha256Text(finalDiff));
  assert.equal(fixTurn?.finalOutput?.diff.baseSha, baseSha);
  assert.notEqual(fixTurn?.finalOutput?.patchId, frozen?.patchId);
  // The post-fix diff has a task path of its own, apart from the shared `artifacts/diff.txt`.
  assert.equal(fixTurn?.finalOutput?.diff.artifactPath, FINAL_OUTPUT_DIFF_COPY);
  const taskDir = path.dirname(getRun(runId)!.taskFile!);
  assert.equal(await readFile(path.join(taskDir, FINAL_OUTPUT_DIFF_COPY), 'utf8'), finalDiff);
  assert.equal(
    await readFile(path.join(gatewayDir, 'first-output.diff'), 'utf8'),
    'first contribution\n',
  );
  assert.equal(await readFile(path.join(gatewayDir, 'first-output-judge.json'), 'utf8'), receipt);
  assert.equal((await readEvalJudgeReceipt(getRun(runId)!))?.result.verdict, 'issues');

  // A replayed REVIEW returns the recorded turn: no second fix, no second capture.
  const replayed = await executeReview(runId, slotId, { validationDepth: 'static-code' });
  assert.equal(replayed.verdict, 'pass');
  assert.equal(replayed.retryCount, 1);
  assert.equal(replayed.attempts?.length, 2);
  await runEvalFixTurn(runId, first, turn);
  assert.equal(turns, 1);
});

test('a trial without the opt-in, and a passing verdict, get no fix turn', async (t) => {
  const plain = await judgedTrial(t);
  const refuse = () => assert.fail('no fix turn may run');
  assert.equal(await runEvalFixTurn(plain.runId, plain.first, refuse), plain.first);
  const opted = await judgedTrial(t, 1);
  const pass: ReviewResult = { ...opted.first, verdict: 'pass', issues: [] };
  assert.deepEqual(await runEvalFixTurn(opted.runId, pass, refuse), { ...pass, maxRetries: 1 });
  assert.equal(opted.blindNow().fixTurn, undefined);
});

test('findings that never reached the worker keep the first verdict and record no final output', async (t) => {
  const { runId, first, blindNow } = await judgedTrial(t, 1);
  const result = await runEvalFixTurn(runId, first, async () => ({
    ...first,
    reason: 'fix-delivery-unavailable: pane is gone',
    fixDeliveryFailure: 'pane is gone',
  }));
  assert.equal(result.verdict, 'issues');
  assert.equal(result.retryCount, 0);
  assert.deepEqual(result.issues, [finding]);
  assert.equal(blindNow().fixTurn?.finalOutput, undefined);
  assert.match(blindNow().fixTurn?.reason ?? '', /pane is gone; The findings did not reach/);
});

test('a worker that blocks its fix leaves the first findings standing', async (t) => {
  const { runId, first, blindNow } = await judgedTrial(t, 1);
  const result = await runEvalFixTurn(runId, first, async () => {
    recordFixContext(runId, 'blocked');
    return {
      ...first,
      verdict: 'blocked',
      reason: 'needs credentials',
      retryCount: 1,
      attempts: [
        ...first.attempts!,
        { loopNumber: 2, mode: 'cold', verdict: 'failed', issues: [finding], unresolvedCount: 1 },
      ],
    };
  });
  assert.equal(result.verdict, 'issues');
  assert.deepEqual(result.issues, [finding]);
  assert.equal(result.reason, 'needs credentials');
  assert.ok(blindNow().fixTurn?.finalOutput, 'what the blocked worker left is still recorded');
});

test('an acknowledged fix that never ends counts as the retry and says why', async (t) => {
  const { runId, first, blindNow } = await judgedTrial(t, 1);
  const result = await runEvalFixTurn(runId, first, async () => {
    recordFixContext(runId, 'working');
    return first;
  });
  assert.equal(result.retryCount, 1);
  assert.equal(result.reason, FIX_TURN_LOST);
  assert.equal(blindNow().fixTurn?.verdict, 'issues');
});

// Whatever the fix worker and the re-review had reached when the gateway stopped.
for (const status of ['working', 'complete', 'failed', 'blocked'] as const)
  test(`a restart ends an unaccepted fix turn with the first findings; worker ${status}`, async (t) => {
    const { runId, first, blindNow } = await judgedTrial(t, 1);
    const stopped = new Error('gateway stopped');
    await assert.rejects(
      runEvalFixTurn(runId, first, () => {
        recordFixContext(runId, status);
        updateRun(runId, {
          agentContexts: [
            ...getRun(runId)!.agentContexts!,
            {
              id: 'review-2',
              role: 'review',
              label: 'Review',
              status: 'working',
              runId,
              slotId,
              artifactScope: EVAL_REVIEW_SCOPE,
              reviewLoopNumber: 2,
              updatedAt: new Date().toISOString(),
            },
          ],
        });
        return Promise.reject(stopped);
      }),
      stopped,
    );
    assert.equal(blindNow().fixTurn, undefined);
    // The real review entry: any send or reviewer launch would fail in this fixture.
    const result = await executeReview(runId, slotId, { validationDepth: 'static-code' });
    assert.equal(result.verdict, 'issues');
    assert.equal(result.reason, FIX_TURN_INTERRUPTED);
    assert.equal(result.retryCount, 0);
    assert.deepEqual(result.issues, [finding]);
    assert.equal(result.attempts?.length, 1);
    assert.equal(blindNow().fixTurn?.finalOutput, undefined);
    assert.deepEqual(
      getRun(runId)!.agentContexts!.map((context) => context.status),
      [status === 'working' ? 'failed' : status, 'failed'],
      'nothing is left open for a later recovery',
    );
    const recorded = blindNow().fixTurn;
    await executeReview(runId, slotId, { validationDepth: 'static-code' });
    assert.deepEqual(blindNow().fixTurn, recorded);
  });

const TURN = 'fix-session:1';

/**
 * Stops the gateway while the worker holds round `round`'s accepted fix: the turn's own code saves
 * what a restart finds, then every later step runs through the real review entry on real files.
 */
async function stoppedWhileFixing(t: TestContext, round: 1 | 2) {
  const trial = await judgedTrial(t, 2);
  const { runId, first } = trial;
  const taskDir = path.posix.join('tasks', path.basename(path.dirname(getRun(runId)!.taskFile!)));
  const signalFile = path.join(repo, taskDir, 'REVIEW-FIX-SIGNAL.json');
  await mkdir(path.dirname(signalFile), { recursive: true });
  t.after(async () => {
    await unwatchContext(slotId, 'review-fix');
    await rm(path.join(repo, 'tasks'), { recursive: true, force: true });
  });
  // The worker can edit its copy of the findings; the recorded ones are what the trial keeps.
  await writeFile(
    path.join(repo, taskDir, 'REVIEW-FIX.md'),
    '# Fix\n\n- [ ] **other.ts:9** Rewritten by the worker\n',
  );
  const sentAt = new Date().toISOString();
  updateRun(runId, {
    status: 'fixing',
    scripted: { mode: 'scenario', scenario: 'late-ack' },
    metrics: { ...getRun(runId)!.metrics, runner: 'scripted' },
    steps: getRun(runId)!.steps.map((step) =>
      step.name === 'review' ? { ...step, status: 'running' } : step,
    ),
  });
  const attempts = [
    ...first.attempts!,
    ...(round === 2 ? [{ ...first.attempts![0]!, loopNumber: 2, issues: [second] }] : []),
  ];
  const stopped = new Error('gateway stopped');
  await assert.rejects(
    runEvalFixTurn(runId, first, async () => {
      await admitEvalFixRound(runId, attempts.at(-1)!.issues!, { attempts, retryCount: round - 1 });
      updateRun(runId, {
        agentContexts: [
          {
            id: 'review-fix',
            role: 'review-fix',
            label: 'Fix',
            status: 'working',
            runId,
            slotId,
            runner: 'scripted',
            artifactScope: EVAL_REVIEW_SCOPE,
            taskFile: path.posix.join(taskDir, 'REVIEW-FIX.md'),
            signalFile: path.posix.join(taskDir, 'REVIEW-FIX-SIGNAL.json'),
            deliveryBaselineRef: baseSha,
            attemptStartedAt: sentAt,
            updatedAt: sentAt,
            promptDeliveryStartedAt: sentAt,
            promptAcceptance: {
              runner: 'scripted',
              deliveryStartedAt: sentAt,
              turnToken: TURN,
              observedAt: 0,
              sessionId: 'fix-session',
              sessionPath: '/fix-session',
            },
          },
        ],
      });
      return awaitReviewFixSignal(runId, TURN, round, () => Promise.reject(stopped));
    }),
    stopped,
  );
  const fix = () => getRun(runId)!.agentContexts!.find(({ role }) => role === 'review-fix')!;
  return {
    ...trial,
    sentAt,
    fix,
    // A block with nothing changed settles without a reviewer, which this fixture cannot launch.
    endFix: () =>
      writeFile(
        signalFile,
        JSON.stringify({
          status: 'blocked',
          reason: 'needs credentials',
          timestamp: new Date(Date.now() + 1000).toISOString(),
        }),
      ),
    restart: async () => {
      const result = await withStepDrainAdmission(
        runId,
        'review',
        0,
        () => {},
        undefined,
        () => executeReview(runId, slotId, { validationDepth: 'static-code' }),
      );
      assert.ok(result);
      return result;
    },
  };
}

for (const round of [1, 2] as const)
  test(`a restart adopts the retained signal of accepted fix round ${round}`, async (t) => {
    const trial = await stoppedWhileFixing(t, round);
    await trial.endFix();
    const result = await trial.restart();
    assert.equal(result.verdict, 'issues');
    assert.equal(result.reason, 'needs credentials');
    assert.equal(result.retryCount, round, 'the resumed round is charged once');
    const raised = [round === 1 ? finding : second];
    assert.deepEqual(result.issues, raised);
    assert.deepEqual(
      result.attempts?.at(-1)?.issues,
      raised,
      'the recorded findings, not the copy the worker rewrote',
    );
    assert.deepEqual(verdictsOf(result), [...Array(round).fill('issues'), 'failed']);
    assert.equal(trial.fix().status, 'blocked');
    assert.equal(trial.fix().promptDeliveryStartedAt, trial.sentAt, 'nothing is sent again');
    assert.ok(trial.blindNow().fixTurn?.finalOutput, 'what the worker left is captured');
  });

test('a resumed last round whose worker never answers is reported as lost', async (t) => {
  const trial = await stoppedWhileFixing(t, 2);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let ended = false;
  const settled = trial.restart().finally(() => (ended = true));
  const deadline = performance.now() + 4000;
  while (!ended && performance.now() < deadline) {
    // Only the wait runs on this clock: the capture after it times real git commands.
    if (trial.fix().status === 'working') t.mock.timers.tick(60_000);
    await nextTurn();
  }
  assert.equal(ended, true, 'the wait never gave up');
  const result = await settled;
  assert.equal(result.reason, FIX_TURN_LOST);
  assert.equal(result.retryCount, 2);
  assert.deepEqual(result.issues, [second]);
  assert.equal(trial.fix().promptDeliveryStartedAt, trial.sentAt, 'nothing is sent again');
});

test('a resumed fix wait stays out of the drain census until its worker ends', async (t) => {
  const trial = await stoppedWhileFixing(t, 1);
  let ended = false;
  const settled = trial.restart().finally(() => (ended = true));
  const blocks = () => gatewayDrainStatus().blocking.length > 0;
  while (!ended && !blocks()) await nextTurn();
  // Recovering the turn is counted; waiting on it is not.
  while (!ended && blocks()) await nextTurn();
  assert.equal(ended, false);
  assert.equal(trial.blindNow().fixTurn, undefined, 'the turn is still open');
  await trial.endFix();
  assert.equal((await settled).reason, 'needs credentials');
  assert.equal(trial.fix().promptDeliveryStartedAt, trial.sentAt, 'nothing is sent again');
});

for (const [name, change] of [
  ['whose acceptance no wait recorded', { reviewFixRetry: undefined }],
  ['recorded for another turn', { reviewFixRetry: { attempt: 0, retryCount: 1, turnToken: 'x' } }],
  [
    'charged beyond the saved rounds',
    { reviewFixRetry: { attempt: 0, retryCount: 2, turnToken: TURN } },
  ],
] as const)
  test(`a restart ends a fix ${name}, even with its signal retained`, async (t) => {
    const trial = await stoppedWhileFixing(t, 1);
    await trial.endFix();
    updateRun(trial.runId, {
      engineState: { ...getRun(trial.runId)!.engineState, ...change },
    });
    const result = await trial.restart();
    assert.equal(result.reason, FIX_TURN_INTERRUPTED);
    assert.equal(result.retryCount, 0);
    assert.equal(trial.fix().status, 'failed');
    assert.equal(trial.blindNow().fixTurn?.finalOutput, undefined);
  });

test('an adopted fix that recovery declines ends the turn instead of sending it again', async (t) => {
  const trial = await stoppedWhileFixing(t, 1);
  // Not this review's checklist: recovery finds no pass of its own to continue.
  updateRun(trial.runId, {
    agentContexts: [{ ...trial.fix(), taskFile: 'tasks/other/REVIEW-FIX.md' }],
  });
  const result = await trial.restart();
  assert.equal(result.reason, FIX_TURN_INTERRUPTED);
  assert.equal(trial.fix().promptDeliveryStartedAt, trial.sentAt);
  assert.equal(trial.fix().status, 'failed');
});

test('findings that mention a reference are never sent, inline or in a feedback file', async (t) => {
  const refuse = () => assert.fail('nothing may be sent');
  const inline = await judgedTrial(t, 1);
  const quoted: ReviewResult = {
    ...inline.first,
    issues: [{ ...finding, description: `Differs from ${root}/product-ref/value.ts` }],
  };
  const result = await runEvalFixTurn(inline.runId, quoted, refuse);
  assert.equal(result.verdict, 'issues');
  assert.equal(result.reason, FIX_TURN_SKIPPED);
  assert.equal(result.retryCount, 0);
  assert.equal(inline.blindNow().fixTurnStartedAt, undefined);

  const filed = await judgedTrial(t, 1);
  const taskDir = path.join(
    repo,
    'tasks',
    path.basename(path.dirname(getRun(filed.runId)!.taskFile!)),
  );
  const feedback = path.join(taskDir, 'artifacts/review-feedback.md');
  await mkdir(path.dirname(feedback), { recursive: true });
  t.after(() => rm(path.join(repo, 'tasks'), { recursive: true, force: true }));
  await writeFile(feedback, 'The summary cites ../declared-checkout/value.ts\n');
  await runEvalFixTurn(filed.runId, filed.first, refuse);
  assert.equal(filed.blindNow().fixTurn?.reason, FIX_TURN_SKIPPED);
  // Feedback that exists and cannot be read is not taken as clean.
  const unreadable = await judgedTrial(t, 1);
  const own = path.join(
    repo,
    'tasks',
    path.basename(path.dirname(getRun(unreadable.runId)!.taskFile!)),
  );
  await mkdir(path.join(own, 'artifacts/review-feedback.md'), { recursive: true });
  await assert.rejects(
    runEvalFixTurn(unreadable.runId, unreadable.first, refuse),
    /could not be read/,
  );
});

test('a reference is recognised in any form, and paths inside the checkout are not one', () => {
  const at = '/work/product';
  const references = {
    mobile: { repo_url: 'https://example.invalid/declared.git', local_name: 'Declared' },
    odd: { repo_url: 'https://example.invalid/odd.git', local_name: 'product, declared' },
    own: { repo_url: 'https://example.invalid/product.git', local_name: 'product' },
  };
  for (const text of [
    'PATH=/work/product/bin:/work/product-ref/bin',
    'git -C/work/product-ref diff',
    'open "/work/My Project/product-ref/a.ts"',
    'file:///work/product-ref/a.ts#L17',
    '--from=/srv/other-ref/a.ts',
    'see /work/sibling/a.ts',
    'see /work/product-2/a.ts',
    'see /WORK/Product-Ref.',
    'Compare with "/work/product@2/src/a.ts"',
    'Compare with "/work/product copy/src/a.ts"',
    'Compare with "/work/product+baseline/src/a.ts"',
    'Compare with /work/product.old/a.ts',
    'Compare with "/work/product, declared/a.ts"',
    'as declared/src/a.ts does',
    'compare ../sibling/a.ts',
    '/work/product/../sibling/a.ts',
    'in ~/work/sibling and $HOME/work/sibling',
  ])
    assert.equal(mentionsReference(text, at, references), true, text);
  for (const text of [
    'Wrong value in src/a.ts:3 and ./b.ts',
    'See /work/product/src/a.ts and "/work/product".',
    'Run it in /work/product. The href and preference stay; ref-counting too.',
    'GET /api/v1/items returned 500',
    'PATH=/work/product/bin:/usr/bin and (/work/product)',
  ])
    assert.equal(mentionsReference(text, at, references), false, text);
});

/** One scripted review round: what the re-review answers after a fix. */
type Round = { verdict: 'pass' | 'issues'; issues?: ReviewIssue[] };

/**
 * The real retry loop and fix turn on the fixture checkout. Only the worker's and reviewer's own turns
 * are scripted: each fix writes its round number into the checkout.
 */
async function multiRound(
  t: TestContext,
  rounds: Round[],
  end?: 'lost' | 'worker-gone' | 'restart' | 'unreadable',
) {
  const trial = await judgedTrial(t, 2);
  const { runId, first } = trial;
  const interrupted = end === 'restart' || end === 'unreadable';
  const relaunchFails = end === 'worker-gone';
  const sent: string[][] = [];
  const modes: unknown[] = [];
  const vars = await loadSlotVars(slotId);
  let looped: ReviewResult | undefined;
  const turn = async () =>
    (looped = await runReviewRetryLoop({
      vars,
      taskDir: 'tasks/multi-round',
      slotId,
      runId,
      start: Date.now(),
      workerRunner: 'claude',
      reviewRunner: 'claude',
      model: 'opus',
      maxRetries: 2,
      reviewTimeoutMs: 1000,
      reviewResult: { ...first, verdict: 'issues', issues: first.issues! },
      priorAttempts: first.attempts,
      retryCount: 0,
      validationDepth: 'static-code',
      artifactScope: EVAL_REVIEW_SCOPE,
      mode: 'cold',
      operatorRequested: true,
      deps: {
        ...PRODUCTION_DEPS,
        isWorkerAlive: async () => !(end === 'worker-gone' && sent.length === 1),
        relaunchWorkerForFix: async () =>
          relaunchFails ? false : assert.fail('the warm worker is reused'),
        getWorkerContextPct: async () => null,
        sendFeedbackToWorker: async (_vars, issues) => {
          sent.push(issues.map(({ description }) => description));
          await writeFile(
            path.join(repo, 'value.ts'),
            `export const value = 'fix ${sent.length}';\n`,
          );
          recordFixContext(runId, 'working');
          return { signalBaseline: '' };
        },
        fixTurnIsActive: async () => false,
        startProgressWatcher: () => ({ stop() {} }),
        restoreWorkerChecklistTargetFromSlot: async () => {},
        unwatchContext: async () => {},
        waitForWorkerSignal: async () => {
          if (sent.length === 2 && end === 'restart') throw new Error('gateway stopped');
          return sent.length === 2 && end === 'lost'
            ? undefined
            : { status: 'complete', timestamp: new Date().toISOString() };
        },
        captureFixDelta: async () => ({
          snapshot: {
            source: 'local-git',
            capturedAt: new Date().toISOString(),
            fixBaseSha: baseSha,
            fixHeadSha: baseSha,
            diffStat: { files: 1, additions: 1, deletions: 1 },
          },
          artifactPaths: [],
        }),
        runReviewAgent: async (...args) => {
          modes.push(args[10]);
          const round = rounds.shift();
          assert.ok(round, 'no review beyond the script');
          if (end === 'unreadable') {
            const taskDir = path.basename(path.dirname(getRun(runId)!.taskFile!));
            const feedback = path.join(repo, 'tasks', taskDir, 'artifacts/review-feedback.md');
            t.after(() => rm(path.join(repo, 'tasks'), { recursive: true, force: true }));
            await mkdir(feedback, { recursive: true });
          }
          return {
            verdict: round.verdict,
            issues: round.issues ?? [],
            mode: 'warm',
            reviewId: first.reviewId,
            reviewSnapshot: first.reviewSnapshot,
          };
        },
      },
    }));
  const frozen = structuredClone(trial.blindNow().firstOutput);
  if (interrupted)
    await assert.rejects(runEvalFixTurn(runId, first, turn), /gateway stopped|could not be read/);
  // After a restart the real review entry runs: any send or reviewer launch fails in this fixture.
  const result = await (interrupted
    ? executeReview(runId, slotId, { validationDepth: 'static-code' })
    : runEvalFixTurn(runId, first, turn));
  assert.deepEqual(trial.blindNow().firstOutput, frozen, 'the first output never moves');
  assert.equal(result.maxRetries, 2);
  const finalDiff = () => readFile(path.join(trial.gatewayDir, 'final-output.diff'), 'utf8');
  return { ...trial, result, sent, modes, finalDiff, loopReason: () => looped!.reason };
}
test('two fix rounds end in a pass, with the output of the second round', async (t) => {
  const run = await multiRound(t, [{ verdict: 'issues', issues: [second] }, { verdict: 'pass' }]);
  assert.equal(run.result.verdict, 'pass');
  assert.equal(run.result.retryCount, 2);
  assert.deepEqual(verdictsOf(run.result), ['issues', 'issues', 'pass']);
  assert.deepEqual(run.sent, [[finding.description], [second.description]]);
  assert.deepEqual(run.modes, ['warm', 'warm'], 'every re-review continues the judge');
  assert.match(await run.finalDiff(), /\+export const value = 'fix 2';/);
  assert.equal(run.blindNow().fixTurn?.retryCount, 2);
});

test('a pass after the first fix leaves the second round unused', async (t) => {
  const run = await multiRound(t, [{ verdict: 'pass' }]);
  assert.equal(run.result.verdict, 'pass');
  assert.equal(run.result.retryCount, 1);
  assert.equal(run.sent.length, 1);
  assert.deepEqual(verdictsOf(run.result), ['issues', 'pass']);
});

test('later findings that mention a reference stop the turn unsent and keep the earlier fix', async (t) => {
  const leaking = { ...second, description: `Differs from ${root}/product-ref/value.ts` };
  const run = await multiRound(t, [{ verdict: 'issues', issues: [leaking] }]);
  assert.deepEqual(run.sent, [[finding.description]], 'the second findings never leave');
  assert.equal(run.result.verdict, 'issues');
  assert.equal(run.result.reason, FIX_TURN_SKIPPED);
  assert.equal(run.result.retryCount, 1);
  assert.deepEqual(verdictsOf(run.result), ['issues', 'issues']);
  assert.deepEqual(run.result.issues, [leaking]);
  assert.match(await run.finalDiff(), /\+export const value = 'fix 1';/);
  assert.equal(run.blindNow().fixTurn?.delivered, true);
});

test('spent fix rounds end with the last findings and every attempt', async (t) => {
  const third = { ...finding, line: 3, description: 'Third finding' };
  const run = await multiRound(t, [
    { verdict: 'issues', issues: [second] },
    { verdict: 'issues', issues: [third] },
  ]);
  assert.equal(run.result.verdict, 'issues');
  assert.equal(run.result.reason, undefined);
  assert.equal(run.result.retryCount, 2);
  assert.deepEqual(verdictsOf(run.result), ['issues', 'issues', 'issues']);
  assert.deepEqual(run.result.issues, [third]);
  assert.ok(run.blindNow().fixTurn?.finalOutput);
});

test('a second fix that never finishes says so and keeps the second findings', async (t) => {
  const run = await multiRound(t, [{ verdict: 'issues', issues: [second] }], 'lost');
  assert.equal(run.result.reason, FIX_TURN_LOST);
  assert.equal(run.result.retryCount, 2);
  assert.deepEqual(run.result.issues, [second]);
});

test('a restart in the second round keeps the first one', async (t) => {
  const run = await multiRound(t, [{ verdict: 'issues', issues: [second] }], 'restart');
  assert.equal(run.result.verdict, 'issues');
  assert.equal(run.result.reason, FIX_TURN_INTERRUPTED);
  assert.equal(run.result.retryCount, 1, 'the interrupted round is not counted');
  assert.deepEqual(verdictsOf(run.result), ['issues', 'issues']);
  assert.deepEqual(run.result.issues, [second]);
  assert.equal(run.sent.length, 2, 'nothing is sent again');
  const { fixTurn, fixTurnRounds } = run.blindNow();
  assert.equal(fixTurn?.finalOutput, undefined, 'a half-done round is not captured');
  assert.equal(fixTurnRounds, undefined);
});

test('unreadable second-round feedback sends nothing and keeps the first round', async (t) => {
  const run = await multiRound(t, [{ verdict: 'issues', issues: [second] }], 'unreadable');
  assert.equal(run.sent.length, 1);
  assert.equal(run.result.reason, FIX_TURN_INTERRUPTED);
  assert.equal(run.result.retryCount, 1);
  assert.deepEqual(run.result.issues, [second]);
});

test('a worker that cannot be relaunched for the second round says so', async (t) => {
  const run = await multiRound(t, [{ verdict: 'issues', issues: [second] }], 'worker-gone');
  assert.equal(run.sent.length, 1);
  assert.equal(run.result.retryCount, 1);
  // The judge's own result has no retries: the trial's budget says that a round was left.
  assert.equal(run.first.maxRetries, 0);
  assert.ok(run.result.retryCount < run.result.maxRetries!);
  assert.equal(run.loopReason(), undefined, 'the loop itself gives no reason');
  assert.equal(run.result.reason, 'The findings did not reach the worker.');
  assert.deepEqual(run.result.issues, [second]);
});

test('a second round that never reached the worker is not counted', async (t) => {
  for (const [retryCount, unconfirmed] of [
    [1, undefined],
    [2, true],
  ] as const) {
    const { runId, first, blindNow } = await judgedTrial(t, 2);
    const result = await runEvalFixTurn(runId, first, async () => {
      recordFixContext(runId, 'failed');
      return {
        ...first,
        reason: 'pane is gone',
        fixDeliveryFailure: 'pane is gone',
        ...(unconfirmed ? { fixDeliveryUnconfirmed: unconfirmed } : {}),
        retryCount,
        attempts: [...first.attempts!, { ...first.attempts![0]!, loopNumber: 2, issues: [second] }],
      };
    });
    assert.equal(result.retryCount, 1);
    assert.deepEqual(result.issues, [second]);
    assert.equal(result.reason, 'pane is gone');
    assert.ok(blindNow().fixTurn?.finalOutput, 'the first round is still captured');
  }
});
