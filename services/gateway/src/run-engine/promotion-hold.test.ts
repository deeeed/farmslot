import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  completesWithoutPublication,
  type Run,
  runCompletionRequestError,
  type RunOutput,
} from '@farmslot/protocol';

import type { execOnSlot } from '../core/exec.js';
import { shouldMarkReadyAfterCompletion } from '../run-completion/orchestrator.js';
import { holdsUnpromotedCandidate } from '../run-lifecycle/parked-work-retention.js';
import { makeVars } from '../runners/test-fixtures.js';
import { createRun, getRun, updateRun, updateRunStep } from '../runs/store.js';
import { runContractSection } from '../tasks/run-contract.js';

import { bindHeldResult, freezeCandidateBranch } from './promotion-hold.js';
import { ciRequiresPublishedPr, shouldPrepareLocalFirstPackage } from './publication-policy.js';
import { completionVerificationMode } from './push-verification.js';
import { deleteTestRunIfPresent, makeRun } from './test-fixtures.js';

const sh = promisify(execFile);
/** As on a slot: every command starts in its repository, here a real one. */
const localExec: typeof execOnSlot = async (vars, cmd) => {
  try {
    const { stdout, stderr } = await sh('/bin/sh', ['-c', String(cmd)], { cwd: vars.remoteRepo });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', exitCode: failed.code ?? 1 };
  }
};

async function candidate(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'promotion-hold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'slot');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.email', 'proof@example.com');
  git('config', 'user.name', 'Proof');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(path.join(repo, 'app.txt'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'trial');
  const created = createRun({ flowType: 'fix-bug', project: 'farm', ticketOrPr: 'HOLD-1' });
  t.after(() => deleteTestRunIfPresent(created.id));
  const run = updateRun(created.id, {
    completionPolicy: 'hold-for-promotion',
    status: 'completing',
    branch: 'trial',
    worktreeHeadAtDispatch: base,
  });
  updateRunStep(run.id, 'complete', { status: 'running' });
  const vars = makeVars({ slotId: 'hold-slot', remoteRepo: repo, repo });
  const freeze = () => freezeCandidateBranch(getRun(run.id)!, vars, 'main', localExec);
  return { repo, remote, git, base, run, freeze };
}

test('a held candidate is frozen where a later branch move cannot change it, and nothing is pushed', async (t) => {
  const { repo, remote, git, base, run, freeze } = await candidate(t);
  await writeFile(path.join(repo, 'app.txt'), 'fixed\n');
  git('commit', '-qam', 'fix');
  const head = git('rev-parse', 'HEAD');
  const held = await freeze();
  assert.deepEqual(held, {
    slotId: 'hold-slot',
    branch: 'trial',
    baseSha: base,
    headSha: head,
    ref: held.ref,
    commitCount: 1,
  });
  assert.ok(held.ref.startsWith(`refs/farmslot/parked/hold-slot/${run.id}/`));
  assert.deepEqual(
    getRun(run.id)?.parkedCommits?.map((entry) => entry.ref),
    [held.ref],
  );
  // Replaying COMPLETE freezes the same commits again without a second record.
  assert.deepEqual(await freeze(), held);
  assert.equal(getRun(run.id)?.parkedCommits?.length, 1);

  git('reset', '-q', '--hard', base);
  assert.equal(git('rev-parse', held.ref), head);
  assert.equal(git('show', `${held.ref}:app.txt`), 'fixed');
  const published = execFileSync('git', ['-C', remote, 'for-each-ref', '--format=%(refname)'], {
    encoding: 'utf8',
  });
  assert.equal(published.trim(), 'refs/heads/main');
});

test('work that a promotion would lose is refused', async (t) => {
  const { repo, git, run, freeze } = await candidate(t);
  await assert.rejects(freeze(), /trial has no commits of its own/);
  await writeFile(path.join(repo, 'app.txt'), 'fixed\n');
  await assert.rejects(freeze(), /tracked changes are not committed/);
  git('commit', '-qam', 'fix');
  git('checkout', '-q', 'main');
  await assert.rejects(freeze(), /not on trial/);
  git('checkout', '-q', 'trial');
  updateRun(run.id, { worktreeHeadAtDispatch: undefined });
  await assert.rejects(freeze(), /does not own a branch/);
  assert.ok(!getRun(run.id)?.parkedCommits?.some((entry) => entry.commits.length));
});

test('a held candidate names its retained result, and a result that was not retained is refused', async () => {
  const candidate = {
    slotId: 'hold-slot',
    branch: 'trial',
    baseSha: 'base',
    headSha: 'head',
    ref: 'refs/farmslot/parked/hold-slot/run/head',
    commitCount: 1,
  };
  const output = {
    capturedAt: '2026-12-23T00:00:00.000Z',
    workerFinished: true,
    artifactManifest: [],
    manifestDigest: 'manifest',
    reportPath: 'artifacts/pr-description.md',
    artifactBundle: {
      storeId: 's',
      bundleDigest: 'bundle',
      taskKey: 't',
      manifestDigest: 'manifest',
    },
  };
  const held = policyRun('hold-for-promotion');
  const readable = async () => 'report';
  assert.deepEqual(await bindHeldResult({ ...held, output }, candidate, readable), {
    ...candidate,
    output: {
      manifestDigest: 'manifest',
      bundleDigest: 'bundle',
      reportPath: 'artifacts/pr-description.md',
    },
  });
  // A file the bundle never keeps is not a loss.
  const excluded = { ...output, retentionMissingData: ['excluded:artifacts/tmp.bin'] };
  assert.ok(await bindHeldResult({ ...held, output: excluded }, candidate, readable));
  const refusals: Array<[Partial<RunOutput>, RegExp]> = [
    [{ artifactBundle: undefined }, /was not retained/],
    [{ reportPath: undefined }, /no worker report/],
    [{ captureError: 'disk full' }, /disk full/],
    [
      { retentionMissingData: ['media-capacity:artifacts/oversize.mp4'] },
      /not retained: media-capacity:artifacts\/oversize\.mp4/,
    ],
  ];
  for (const [broken, message] of refusals)
    await assert.rejects(
      bindHeldResult({ ...held, output: { ...output, ...broken } }, candidate, readable),
      message,
    );
  await assert.rejects(
    bindHeldResult({ ...held, output: undefined }, candidate, readable),
    /was not retained/,
  );
  // The recorded bundle does not exist, so the real reader finds no report in it.
  await assert.rejects(
    bindHeldResult({ ...held, output }, candidate),
    /its report cannot be read back/,
  );
});

const policyRun = (completionPolicy: Run['completionPolicy'], flowType: Run['flowType'] = 'dev') =>
  makeRun({ flowType, mode: 'autonomous', completionPolicy });

test('every publication step reads a held run as unpublished, and it still needs commits', () => {
  for (const flowType of ['dev', 'fix-bug'] as const) {
    const held = policyRun('hold-for-promotion', flowType);
    assert.equal(completesWithoutPublication(held), true);
    assert.equal(shouldPrepareLocalFirstPackage(held), false);
    assert.equal(ciRequiresPublishedPr(held), false);
    assert.equal(shouldMarkReadyAfterCompletion(held), false);
    assert.equal(completionVerificationMode(held), 'commit');
    // The same run under the default policy publishes, so each check above can fail.
    const published = policyRun('default', flowType);
    assert.equal(completesWithoutPublication(published), false);
    assert.equal(shouldPrepareLocalFirstPackage(published), true);
    assert.equal(ciRequiresPublishedPr(published), true);
    assert.equal(shouldMarkReadyAfterCompletion(published), true);
  }
});

test('a held worker is told to commit and never push, also in a comparison', () => {
  for (const lane of ['production', 'comparison'] as const) {
    const contract = runContractSection(
      { flowType: 'fix-bug', mode: 'autonomous', completionPolicy: 'hold-for-promotion', lane },
      'temp/tasks/t',
    );
    assert.match(contract ?? '', /held for promotion: never `git push` and never run a `gh pr`/);
    assert.doesNotMatch(contract ?? '', /publication gate|CI-FIX\.md/);
  }
});

test('only flows that own a branch can be held, and an unknown policy is refused', () => {
  const error = (flowType: Run['flowType'], completionPolicy: unknown) =>
    // A raw RPC can send any value.
    runCompletionRequestError({ flowType, ...JSON.parse(JSON.stringify({ completionPolicy })) });
  assert.equal(error('dev', 'hold-for-promotion'), null);
  assert.equal(error('fix-bug', 'hold-for-promotion'), null);
  for (const flowType of ['qa', 'review-pr', 'pr-complete', 'update-branch'] as const)
    assert.match(error(flowType, 'hold-for-promotion') ?? '', /only for dev and fix-bug runs/);
  const inMode = (mode?: 'interactive' | 'validation' | 'autonomous') =>
    runCompletionRequestError({ flowType: 'dev', completionPolicy: 'hold-for-promotion', mode });
  assert.deepEqual([inMode(), inMode('autonomous')], [null, null]);
  for (const mode of ['interactive', 'validation'] as const)
    assert.match(inMode(mode) ?? '', /only for autonomous runs/);
  assert.match(error('dev', 'hold') ?? '', /completionPolicy must be/);
});

test('a finished held run protects its frozen commits until its PR is recorded', () => {
  const held = { ...policyRun('hold-for-promotion'), status: 'done' as const };
  assert.equal(holdsUnpromotedCandidate(held), true);
  assert.equal(holdsUnpromotedCandidate({ ...held, completionPolicy: 'artifact-only' }), false);
  assert.equal(holdsUnpromotedCandidate({ ...held, status: 'failed' }), false);
  const pr = { host: 'github.com', repo: 'example/app', number: 7 };
  assert.equal(
    holdsUnpromotedCandidate({
      ...held,
      prPublications: [{ pr, publishedAt: '2026-12-23T00:00:00.000Z' }],
    }),
    false,
  );
});
