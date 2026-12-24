// The opted-in fix turn on a real checkout, run store and review entry. Only the reviewer's model
// process has a stand-in.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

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
let reReview: (loopNumber: number) => void = () => assert.fail('no reviewer may start');
const reviewAgent = await import('../review/native-review-agent.js');
mock.module('../review/native-review-agent.js', {
  namedExports: {
    ...reviewAgent,
    runNativeReviewAgent: async ({ loopNumber }: { loopNumber: number }) => {
      reReview(loopNumber);
      return { verdict: 'pass' as const, issues: [] };
    },
  },
});
const { executeReview } = await import('../review/orchestrator.js');
const { getOrchestratorTaskRoot } = await import('../core/config.js');
const { rewriteStatusFile } = await import('../core/state.js');
const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { firstOutputFixture } = await import('./first-output.test-support.js');
const { EVAL_REVIEW_SCOPE, FIX_TURN_LOST, runEvalFixTurn } = await import('./fix-turn.js');
const { REVIEW_FIX_CHECKLIST_TARGET } = await import('../tasks/checklist-target.js');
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

/** A trial whose first output is frozen and judged `issues`. */
async function judgedTrial(t: TestContext, reviewMaxRetries?: 1) {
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

function recordFixContext(
  runId: string,
  status: 'working' | 'complete' | 'failed' | 'blocked',
  delivery: Partial<AgentContext> = {},
) {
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
        ...delivery,
      },
    ],
  });
}

/** The worker's own terminal fix signal, on disk as the gateway reads it after a restart. */
async function endFix(status: 'complete' | 'failed' | 'blocked'): Promise<string> {
  const taskDir = 'tasks/restarted';
  await mkdir(path.join(repo, taskDir), { recursive: true });
  await writeFile(
    path.join(repo, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal),
    JSON.stringify({
      status,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      reason: 'needs credentials',
    }),
  );
  return `${taskDir}/REVIEW-FIX.md`;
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
  assert.equal(await runEvalFixTurn(opted.runId, pass, refuse), pass);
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

for (const fix of ['complete', 'failed', 'blocked'] as const)
  test(`a restart after the re-review settled reviews nothing again; worker ${fix}`, async (t) => {
    const { runId, first, blindNow } = await judgedTrial(t, 1);
    recordFixContext(runId, fix, { taskFile: await endFix(fix) });
    const attempt = {
      loopNumber: 2,
      mode: 'warm' as const,
      verdict: 'pass' as const,
      issues: [],
      unresolvedCount: 0,
    };
    await recordEvalJudgeResult(getRun(runId)!, { ...first, verdict: 'pass', attempts: [attempt] });
    assert.equal((await readEvalJudgeReceipt(getRun(runId)!))?.result.verdict, 'issues');
    const reviewer = (reviewResultValidatedAt?: string) => {
      const now = new Date().toISOString();
      updateRun(runId, {
        agentContexts: [
          ...getRun(runId)!.agentContexts!.filter(({ role }) => role !== 'review'),
          {
            id: 'review-2',
            role: 'review',
            label: 'Review',
            status: reviewResultValidatedAt ? 'complete' : 'working',
            runId,
            slotId,
            artifactScope: EVAL_REVIEW_SCOPE,
            reviewLoopNumber: 2,
            reviewResultValidatedAt,
            updatedAt: now,
          },
        ],
      });
    };
    // A reviewer that is still open is reattached and settled by the review itself.
    reviewer();
    const reattached = new Error('reattached');
    await assert.rejects(
      runEvalFixTurn(runId, first, () => Promise.reject(reattached)),
      reattached,
    );
    reviewer(new Date().toISOString());
    const result = await executeReview(runId, slotId, { validationDepth: 'static-code' });
    // The same as without a restart: only a block overrides the re-review, with its own reason.
    const expected = fix === 'blocked' ? 'issues' : 'pass';
    const reason = fix === 'blocked' ? 'needs credentials' : undefined;
    assert.equal(result.verdict, expected);
    assert.equal(result.reason, reason);
    assert.deepEqual(
      result.attempts?.map((entry) => [entry.verdict, entry.reason]),
      [
        ['issues', undefined],
        [fix === 'blocked' ? 'failed' : 'pass', reason],
      ],
    );
    assert.equal(blindNow().fixTurn?.verdict, expected);
    assert.equal(blindNow().fixReview, undefined);
  });

test('a restarted review never sends a second fix once the first send ended', async (t) => {
  const { runId, blindNow } = await judgedTrial(t, 1);
  recordFixContext(runId, 'failed', { promptDeliveredAt: new Date().toISOString() });
  const result = await executeReview(runId, slotId, { validationDepth: 'static-code' });
  assert.equal(result.verdict, 'issues');
  assert.equal(result.reason, FIX_TURN_LOST);
  assert.equal(result.retryCount, 1);
  assert.equal(blindNow().fixTurn?.reason, FIX_TURN_LOST);
});

// A native command id is stored before the send, and a send recovery gave up on is `blocked`.
for (const status of ['failed', 'blocked'] as const)
  test(`a send that ended ${status} before the restart is no retry`, async (t) => {
    const { runId, blindNow } = await judgedTrial(t, 1);
    recordFixContext(runId, status, { nativeCommandId: 'allocated-before-the-send' });
    const result = await executeReview(runId, slotId, { validationDepth: 'static-code' });
    assert.equal(result.retryCount, 0);
    assert.equal(blindNow().fixTurn?.finalOutput, undefined);
    assert.match(blindNow().fixTurn?.reason ?? '', /did not reach the worker/);
  });

// The gateway stopped after the worker ended its fix and before its re-review settled.
for (const fix of ['complete', 'failed', 'blocked'] as const)
  test(`a restart during the re-review finishes it; worker ${fix}`, async (t) => {
    const { runId, blindNow } = await judgedTrial(t, 1);
    recordFixContext(runId, fix, { taskFile: await endFix(fix) });
    const loops: number[] = [];
    reReview = (loop) => loops.push(loop);
    t.after(() => (reReview = () => assert.fail('no reviewer may start')));
    const result = await executeReview(runId, slotId, { validationDepth: 'static-code' });
    assert.deepEqual(loops, [2], 'the re-review continues at its own loop');
    assert.equal(result.verdict, fix === 'blocked' ? 'issues' : 'pass');
    assert.equal(result.reason, fix === 'blocked' ? 'needs credentials' : undefined);
    assert.equal(result.retryCount, 1);
    assert.deepEqual(
      result.attempts?.map(({ verdict }) => verdict),
      ['issues', fix === 'blocked' ? 'failed' : 'pass'],
    );
    assert.ok(blindNow().fixTurn?.finalOutput);
  });
