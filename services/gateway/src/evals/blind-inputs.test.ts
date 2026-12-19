import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  EVAL_EXPOSED_TRIAL_REASON,
  type EvalBlindTrial,
  evalComparisonEligibility,
  type ResultPackageManifest,
} from '@farmslot/protocol';

import { buildSourceDiffFilter } from '../core/source-diff-filter.js';

import {
  assertBlindProblem,
  blindMarkerIn,
  blindTrialEligibility,
  buildBlindInputAuditCommand,
  referenceCommits,
  referenceInputMarkers,
  sourceComparisonDiff,
  stablePatchId,
} from './blind-inputs.js';

const patch = (file: string, value = 'fixed') =>
  `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+${value}\n`;

test('reference patches use the same source filter and stable identity as candidate output', async () => {
  const filter = buildSourceDiffFilter();
  const candidate = patch('src/fee.ts');
  const reference = candidate + patch('yarn.lock');
  assert.equal(sourceComparisonDiff(reference, filter), candidate);
  assert.equal(
    await stablePatchId(sourceComparisonDiff(reference, filter)),
    await stablePatchId(candidate),
  );
  assert.equal(
    await stablePatchId(candidate.replace('+fixed', '+  fixed')),
    await stablePatchId(candidate),
  );
  assert.notEqual(
    await stablePatchId(patch('src/fee.ts', 'different')),
    await stablePatchId(candidate),
  );
  assert.equal(await stablePatchId(''), '');
  assert.throws(() => sourceComparisonDiff('# PR description', filter), /native reference/);
});

test('blind problem input rejects reference links, SHAs, manifests and patches', () => {
  const markers = ['#291', '77c08afb', '/gateway/experiment-manifest.json'];
  assert.equal(assertBlindProblem('Show the fee discount.', markers), 'Show the fee discount.');
  for (const problem of [
    undefined,
    'Replay #291',
    'Use 77C08AFB',
    '/gateway/experiment-manifest.json',
    patch('src/a.ts'),
  ])
    assert.throws(() => assertBlindProblem(problem, markers), /problem|reference material/);
});

test('blind markers forbid the operator family id and every merged PR head', () => {
  const reference: Pick<
    ResultPackageManifest,
    'source' | 'diff' | 'familyId' | 'packageId' | 'packageHash'
  > = {
    familyId: 'family-pr-4821-sample-repo',
    packageId: 'package-reference',
    packageHash: 'hash-reference',
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
      headSha: 'c'.repeat(40),
    },
    source: {
      kind: 'merged-pr',
      repo: 'example/repo',
      prNumber: 4821,
      title: 'Apply the loyalty discount to fees',
      baseSha: 'b'.repeat(40),
      headSha: 'c'.repeat(40),
      prBaseSha: 'a'.repeat(40),
      prHeadSha: 'd'.repeat(40),
      mergeCommitSha: 'c'.repeat(40),
    },
  };
  assert.deepEqual(referenceCommits(reference), ['c'.repeat(40), 'd'.repeat(40)]);
  const markers = referenceInputMarkers(reference, '/eval/experiment.json', '/eval/ref.json');
  assert.ok(markers.includes('family-pr-4821-sample-repo'));
  assert.ok(markers.includes('#4821'));
  assert.ok(markers.includes('Apply the loyalty discount to fees'));
  // The landed base is where the worker starts; it is never a forbidden input.
  assert.ok(!markers.includes('b'.repeat(40)));
  assert.throws(
    () => assertBlindProblem('Continue family-pr-4821-sample-repo.', markers),
    /reference material/,
  );
  assert.ok(markers.includes('pr4821') && markers.includes('4821'));
  // A bare PR id matches as a whole token, never inside a hex digest.
  for (const text of ['see PR4821', 'branch eval/pr-4821', '4821-fee-fix', 'id_4821'])
    assert.notEqual(blindMarkerIn(text, ['pr4821', '4821']), undefined, text);
  for (const text of ['build a4821b0', 'port 48210', 'see 14821'])
    assert.equal(blindMarkerIn(text, ['pr4821', '4821']), undefined, text);
  // The task-tree audit applies the same token rule to file names and contents.
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-token-'));
  try {
    const audit = () =>
      spawnSync('bash', ['-c', buildBlindInputAuditCommand(root, ['4821'])], { encoding: 'utf8' })
        .status;
    writeFileSync(path.join(root, 'TASK.md'), 'base a4821b0, port 48210');
    assert.equal(audit(), 0);
    writeFileSync(path.join(root, 'TASK.md'), 'continue eval/pr-4821');
    assert.notEqual(audit(), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('legacy Markdown reference diffs explain how to recreate a blind experiment', () => {
  assert.throws(
    () =>
      sourceComparisonDiff(
        '# Reference diff\n\n```diff\n@@ -1 +1 @@\n-old\n+fixed\n```',
        buildSourceDiffFilter(),
      ),
    /Archive the existing experiment.*eval\.experiment\.create/,
  );
});

test('the task tree audit rejects nested answer files and reference content without printing it', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-inputs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'inputs'));
  writeFileSync(path.join(root, 'TASK.md'), '# Ticket\nFix the discount.');
  const command = buildBlindInputAuditCommand(root, ['77c08afb', '#291']);
  assert.equal(JSON.parse(execFileSync('bash', ['-c', command], { encoding: 'utf8' })).clean, true);
  const assertRejected = () => {
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /secret reference text/);
  };
  writeFileSync(path.join(root, 'inputs', 'ordinary.md'), 'secret reference text 77c08afb');
  assertRejected();
  rmSync(path.join(root, 'inputs', 'ordinary.md'));
  writeFileSync(path.join(root, 'inputs', 'experiment-manifest.json'), '{}');
  assertRejected();
  rmSync(path.join(root, 'inputs', 'experiment-manifest.json'));
  symlinkSync('/not-read', path.join(root, 'inputs', 'link'));
  assertRejected();
});

test('after first output only worker output may cite the reference; gateway inputs stay audited', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-inputs-outputs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const markers = ['#12252', '/pull/12252'];
  const outputs = { roots: ['artifacts'], suffix: '.worker' };
  const audit = (workerOutputs?: { roots: string[]; suffix: string }) =>
    spawnSync('bash', ['-c', buildBlindInputAuditCommand(root, markers, workerOutputs)], {
      encoding: 'utf8',
    });
  const assertClean = () => {
    const result = audit(outputs);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).clean, true);
  };
  const assertRejected = (pattern: RegExp, workerOutputs = outputs) => {
    const result = audit(workerOutputs);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /merged in #12252/);
  };
  for (const directory of ['inputs', 'artifacts', 'subtasks'])
    mkdirSync(path.join(root, directory));
  const gatewayFiles: Record<string, string> = {
    'TASK.md': 'FAMILY_ID: era2-qa-canary',
    'CHECKLIST.md': '- [ ] Check the order form',
    mark: 'ready',
    'inputs/handoff.json': '{}',
    'subtasks/qa-cases.md': '- [ ] Case 1',
  };
  for (const [file, content] of Object.entries(gatewayFiles))
    writeFileSync(path.join(root, file), content);
  // Run 790218de: the worker inspected the proof commit and its own output cites it.
  writeFileSync(path.join(root, 'artifacts', 'pr-verdicts.json'), '{"note":"merged in #12252"}');
  writeFileSync(path.join(root, 'subtasks', 'qa-cases.md.worker'), 'see /pull/12252');
  writeFileSync(path.join(root, 'CHECKLIST.md.worker'), 'merged in #12252');

  // Before first output the whole task tree is a worker input.
  const full = audit();
  assert.notEqual(full.status, 0);
  assert.match(
    full.stderr,
    /present in worker inputs: (artifacts\/|subtasks\/|CHECKLIST\.md\.worker)/,
  );
  assertClean();

  // Gateway-written inputs, including dispatched sidecars, still reject the reference.
  for (const file of [...Object.keys(gatewayFiles), 'assets/data.json']) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, 'merged in #12252');
    assertRejected(new RegExp(`present in worker inputs: ${file.replace('.', '\\.')}$`, 'm'));
    if (gatewayFiles[file] === undefined) rmSync(target);
    else writeFileSync(target, gatewayFiles[file]);
  }
  writeFileSync(path.join(root, 'inputs', 'experiment-manifest.json'), '{}');
  assertRejected(/named in worker inputs/);
  rmSync(path.join(root, 'inputs', 'experiment-manifest.json'));
  assertClean();

  // A link is refused everywhere, worker output included.
  const outside = mkdtempSync(path.join(os.tmpdir(), 'blind-inputs-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  for (const file of ['inputs', 'artifacts', 'TASK.md']) {
    const target = path.join(root, file);
    const moved = path.join(outside, file);
    renameSync(target, moved);
    symlinkSync(moved, target);
    assertRejected(new RegExp(`symbolic link: ${file.replace('.', '\\.')}$`, 'm'));
    rmSync(target);
    renameSync(moved, target);
  }
  assertClean();
  for (const escaping of ['../escape', 'artifacts/../..', '/etc', '', '.'])
    assertRejected(/must be relative paths inside the task/, {
      roots: [escaping],
      suffix: '.worker',
    });
});

test('only a verified, distinct first output can enter comparison; legacy output remains invalid', () => {
  const blind: EvalBlindTrial = {
    version: 1,
    baseSha: 'a'.repeat(40),
    problemDigest: 'problem',
    referenceCommits: ['b'.repeat(40)],
    referencePatchId: 'reference',
    forbiddenInputs: [],
    isolation: { slotId: 'owned', slotEpoch: 1, capsulePath: 'capsule', verifiedAt: 'now' },
    firstOutput: {
      headSha: 'c'.repeat(40),
      capturedAt: 'now',
      diffPath: 'first.diff',
      diffSha256: 'hash',
      patchId: 'reference',
      diff: {
        kind: 'contribution',
        source: 'artifact',
        available: true,
        files: 1,
        additions: 1,
        deletions: 1,
      },
    },
  };
  assert.equal(blindTrialEligibility(blind).status, 'contaminated');
  const normal: EvalBlindTrial = { ...blind, executionPolicy: 'normal-slot', isolation: undefined };
  assert.equal(
    blindTrialEligibility(normal).status,
    'eligible',
    'patch equality alone is not answer access',
  );
  assert.equal(blindTrialEligibility({ ...normal, firstOutput: undefined }).status, 'invalid');
  const exposed = blindTrialEligibility({ ...normal, exposed: true });
  assert.deepEqual([exposed.status, exposed.reason], ['invalid', EVAL_EXPOSED_TRIAL_REASON]);
  assert.equal(
    blindTrialEligibility({ ...normal, invalidReason: 'Changed frozen bytes' }).status,
    'invalid',
  );

  assert.equal(
    blindTrialEligibility({
      ...blind,
      firstOutput: { ...blind.firstOutput!, patchId: 'different' },
    }).status,
    'eligible',
  );
  assert.equal(
    blindTrialEligibility({ ...blind, invalidReason: 'Reference Git became available' }).status,
    'invalid',
  );
  assert.equal(blindTrialEligibility(undefined).status, 'invalid');
  assert.equal(evalComparisonEligibility({ role: 'candidate' }).status, 'invalid');
  assert.equal(evalComparisonEligibility({ role: 'reference' }).status, 'eligible');
});
