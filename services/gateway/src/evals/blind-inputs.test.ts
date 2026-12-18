import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  EVAL_EXPOSED_TRIAL_REASON,
  type EvalBlindTrial,
  evalComparisonEligibility,
} from '@farmslot/protocol';

import { buildSourceDiffFilter } from '../core/source-diff-filter.js';

import {
  assertBlindProblem,
  blindTrialEligibility,
  buildBlindInputAuditCommand,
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

test('after first output only gateway inputs are audited; worker outputs may cite the reference', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-inputs-roots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const markers = ['#12252', '/pull/12252'];
  const gatewayRoots = ['TASK.md', 'inputs', 'assets'];
  const audit = (includeRoots?: readonly string[], target = root) =>
    spawnSync(
      'bash',
      ['-c', buildBlindInputAuditCommand(target, markers, includeRoots ? { includeRoots } : {})],
      { encoding: 'utf8' },
    );
  const assertClean = (includeRoots?: readonly string[]) => {
    const result = audit(includeRoots);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).clean, true);
  };
  const assertRejected = (pattern: RegExp, includeRoots: readonly string[] = gatewayRoots) => {
    const result = audit(includeRoots);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /merged in #12252/);
  };
  mkdirSync(path.join(root, 'inputs'));
  mkdirSync(path.join(root, 'artifacts'));
  mkdirSync(path.join(root, 'subtasks'));
  writeFileSync(path.join(root, 'TASK.md'), 'FAMILY_ID: era2-qa-canary');
  writeFileSync(path.join(root, 'inputs', 'handoff.json'), '{}');
  writeFileSync(path.join(root, 'artifacts', 'pr-verdicts.json'), '{"note":"merged in #12252"}');
  writeFileSync(path.join(root, 'subtasks', 'qa-cases.md.worker'), 'see /pull/12252');
  writeFileSync(path.join(root, 'subtasks', 'qa-cases.md'), 'merged in #12252');

  // Before first output the whole task tree is a worker input.
  const full = audit();
  assert.notEqual(full.status, 0);
  assert.match(full.stderr, /present in worker inputs: (artifacts|subtasks)\//);
  // After first output, worker and reviewer outputs no longer abort the audit.
  assertClean(gatewayRoots);

  for (const [file, content] of [
    ['TASK.md', 'Replay #12252'],
    ['inputs/secret.md', 'merged in #12252'],
    ['assets/data.json', '{"pr":"/pull/12252"}'],
  ] as const) {
    const target = path.join(root, file);
    const original = file === 'TASK.md' ? 'FAMILY_ID: era2-qa-canary' : undefined;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    assertRejected(/present in worker inputs/);
    if (original) writeFileSync(target, original);
    else rmSync(target);
  }
  writeFileSync(path.join(root, 'inputs', 'experiment-manifest.json'), '{}');
  assertRejected(/named in worker inputs/);
  rmSync(path.join(root, 'inputs', 'experiment-manifest.json'));
  assertClean(gatewayRoots);

  // A linked input root is refused before it is followed.
  const outside = mkdtempSync(path.join(os.tmpdir(), 'blind-inputs-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(path.join(outside, 'TASK.md'), 'clean');
  rmSync(path.join(root, 'inputs'), { recursive: true });
  symlinkSync(outside, path.join(root, 'inputs'));
  assertRejected(/symbolic link: inputs$/m);
  rmSync(path.join(root, 'inputs'));
  mkdirSync(path.join(root, 'inputs'));
  rmSync(path.join(root, 'TASK.md'));
  symlinkSync(path.join(outside, 'TASK.md'), path.join(root, 'TASK.md'));
  assertRejected(/symbolic link: TASK\.md$/m);
  rmSync(path.join(root, 'TASK.md'));
  // Missing roots are skipped; escaping or empty roots are refused.
  assertClean(gatewayRoots);
  for (const escaping of ['../escape', 'inputs/../../escape', '/etc', '', '.'])
    assertRejected(/must be relative paths inside the task/, [escaping]);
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
