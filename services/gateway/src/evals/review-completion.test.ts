// A review trial from its task to its judge: real task init, the task's own `mark`, then the freeze
// of its two artifacts, on a project whose dev runs owe a PR description and recipe verdicts.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { EvalBlindTrial, WorkerTerminalContractDocument } from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'review-completion-'));
const previous = { root: process.env.FARMSLOT_ROOT, pool: process.env.FARMSLOT_DEMO_POOL };
process.env.FARMSLOT_ROOT = root;
process.env.FARMSLOT_DEMO_POOL = '1';
after(() => {
  if (previous.root === undefined) delete process.env.FARMSLOT_ROOT;
  else process.env.FARMSLOT_ROOT = previous.root;
  if (previous.pool === undefined) delete process.env.FARMSLOT_DEMO_POOL;
  else process.env.FARMSLOT_DEMO_POOL = previous.pool;
  rmSync(root, { recursive: true, force: true });
});
const project = 'review-farm';
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const repository = path.resolve(import.meta.dirname, '../../../..');
const poolFile = path.join(root, 'pool/farmslot-demo.json');
mkdirSync(path.dirname(poolFile), { recursive: true });
cpSync(path.join(repository, 'pool/farmslot-demo.json'), poolFile);
put(poolFile, JSON.stringify({ ...JSON.parse(readFileSync(poolFile, 'utf8')), project }));
put(path.join(root, 'CLAUDE.md'), '# Isolated fixture farm\n');
put(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
put(path.join(root, 'services/gateway/package.json'), '{}');
const pack = path.join(root, 'projects', project);
put(
  path.join(pack, 'project.json'),
  JSON.stringify({
    name: project,
    execution_templates: { sources: [] },
    worker_terminal: {
      flows: {
        dev: {
          acceptance: { require: true },
          complete: {
            report: 'artifacts/pr-description.md',
            artifacts: ['artifacts/pr-description.md'],
          },
        },
      },
    },
  }),
);
put(path.join(pack, 'templates/worker/dev.md'), '# Dev\n\n## Checklist\n\n- [ ] 1. Finish\n');

const { createRun, updateRun } = await import('../runs/store.js');
const { writeTaskFixture } = await import('../tasks/writer.test-support.js');
const { acceptanceSections } = await import('../review/acceptance-sections.js');
const { unavailableDiff } = await import('./package-store.js');
const { scrubbedProofSource } = await import('./proof-scrubbed-commits.js');
const { freezeReviewOutput, readReviewOutput, reviewOutputRecord } =
  await import('./review-output.js');
const { verifySuppliedOutput } = await import('./supplied-output.js');
const { sha256Text } = await import('../run-engine/diff-artifact-utils.js');

const sha = (letter: string) => letter.repeat(40);
const source = scrubbedProofSource(
  { baseSha: sha('a'), headSha: sha('b'), treeSha: sha('c'), diffSha256: 'd'.repeat(64) },
  sha('e'),
);
const baseSha = source.scrubbedHeadSha ?? '';
const firstOutput = (): NonNullable<EvalBlindTrial['firstOutput']> => ({
  diffPath: path.join(root, 'eval/first-output.diff'),
  diffSha256: '',
  patchId: '',
  diff: unavailableDiff('fixture'),
  headSha: baseSha,
  capturedAt: '2026-01-01T00:00:00.000Z',
});

test('a review trial finishes with its two artifacts, which its judge scores', async () => {
  const { id } = createRun({
    project,
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'REVIEW-1',
  });
  const run = updateRun(id, {
    slotId: 'demo-ff-1',
    ticketData: {
      source: 'manual',
      title: 'Review the cart change',
      description: 'Check the cart total.',
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
    engineState: {
      evalExperiment: {
        experimentId: 'e',
        experimentKey: 'k',
        experimentManifestPath: path.join(root, 'eval/experiment.json'),
        packagePath: path.join(root, 'eval/candidate.json'),
        candidateStrategyFingerprint: 'f',
        trialId: 't',
        recipeLibraries: { requested: [], resolved: [], harnessLibraries: '' },
        blind: {
          version: 1,
          baseSha,
          problemDigest: 'problem',
          forbiddenInputs: [],
          referenceCommits: [],
          referencePatchId: 'patch',
          reviewInput: { version: 1, source },
        },
      },
    },
  });
  run.taskFile = await writeTaskFixture(run, { skipCollisionCheck: true });
  const taskDir = path.dirname(run.taskFile);
  const read = (file: string) => readFileSync(path.join(taskDir, file), 'utf8');
  execFileSync('git', ['-C', taskDir, 'init', '-q']);
  execFileSync('git', [
    ...['-C', taskDir, '-c', 'user.name=F', '-c', 'user.email=f@example.invalid'],
    ...['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'test: base'],
  ]);

  const task = read('TASK.md');
  assert.match(task, new RegExp(`git diff ${source.scrubbedBaseSha} ${baseSha}`));
  assert.doesNotMatch(task, new RegExp(`${sha('a')}|${sha('b')}`), 'original commits stay hidden');
  const contract: WorkerTerminalContractDocument = JSON.parse(
    read('inputs/worker-terminal-contract.json'),
  );
  assert.deepEqual(contract.commands.complete.artifacts, [
    'artifacts/review-report.md',
    'artifacts/line-comments.json',
  ]);

  const complete = () =>
    spawnSync(path.join(taskDir, 'mark'), ['complete', '--mark-last'], {
      cwd: taskDir,
      encoding: 'utf8',
    });
  assert.match(complete().stderr, /missing required artifact: artifacts\/review-report\.md/);
  const missing = await freezeReviewOutput(run, firstOutput(), '');
  assert.match(missing ?? '', /left no artifacts\/review-report\.md/);
  put(path.join(taskDir, 'artifacts/review-report.md'), '# Review\n\n```ts\nold\n```\n');
  const comments = [
    { path: 'src/cart.ts', line: 3, severity: 'Major', body: 'Wrong total' },
    { path: 'src/cart.ts', line: 9, severity: 'minor', body: 'Unused' },
  ];
  put(path.join(taskDir, 'artifacts/line-comments.json'), JSON.stringify({ comments }));
  const done = complete();
  assert.equal(done.status, 0, done.stderr);

  // A reviewer that edits or commits has no scorable review.
  const edited = await freezeReviewOutput(run, firstOutput(), 'diff');
  assert.match(edited ?? '', /changed the checkout/);
  const moved = { ...firstOutput(), headSha: sha('9') };
  assert.match((await freezeReviewOutput(run, moved, '')) ?? '', /changed the checkout/);

  mkdirSync(path.join(root, 'eval'), { recursive: true });
  const frozen = firstOutput();
  assert.equal(await freezeReviewOutput(run, frozen, ''), undefined);
  const blind = run.engineState?.evalExperiment?.blind;
  assert.ok(blind && frozen.reviewPackage);
  blind.firstOutput = frozen;
  const { reviewOutput } = await reviewOutputRecord(run);
  assert.deepEqual(reviewOutput, {
    sha256: frozen.reviewPackage.sha256,
    findings: 2,
    severities: { major: 1, minor: 1 },
  });
  const judge = await acceptanceSections(async () => null, run);
  assert.match(judge, /Judge a code review/);
  assert.match(judge, /Wrong total/);
  assert.match(judge, /````markdown\n# Review/, 'the report cannot close its own fence');

  // A restart rebuilds the first output from its checkpoint, which keeps no bundle of its own.
  const bundle = { storeId: 's', bundleDigest: 'b', taskKey: 'k', manifestDigest: 'm' };
  const refreeze = (value: unknown) => {
    const kept = { ...JSON.parse(readFileSync(frozen.reviewPackage!.path, 'utf8')), bundle: value };
    const file = path.join(root, 'eval/recovered.json');
    writeFileSync(file, JSON.stringify(kept));
    return {
      ...firstOutput(),
      reviewPackage: { path: file, sha256: sha256Text(JSON.stringify(kept)) },
    };
  };
  const recovered = refreeze(bundle);
  await verifySuppliedOutput(run, recovered);
  assert.deepEqual(recovered.artifactBundle, bundle);
  await assert.rejects(verifySuppliedOutput(run, refreeze('x')), /bundle reference is invalid/);

  // The worker's later edits never reach the frozen answer; a changed freeze is refused.
  put(path.join(taskDir, 'artifacts/review-report.md'), '# Rewritten\n');
  assert.match((await readReviewOutput(run))?.report ?? '', /^# Review/);
  const text = readFileSync(frozen.reviewPackage.path, 'utf8');
  writeFileSync(frozen.reviewPackage.path, text.replace('Wrong total', 'Fine'));
  await assert.rejects(readReviewOutput(run), /altered/);
});
