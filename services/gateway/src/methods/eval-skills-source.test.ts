import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  type EvalExperimentManifest,
  type EvalTrialStartParams,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';

import { writeEvalExperimentManifest, writeResultPackageManifest } from '../evals/package-store.js';
import { removeProtectedSkillsSnapshot } from '../host-services/skills-source-override.js';
import { deleteRun, getRun, updateRun } from '../runs/store.js';
import { taskTemplateSkillsSource } from '../tasks/writer.js';

import { evalTrialStart } from './eval.js';

// The demo pool's local farmslot-farm slots make local Skills overrides placeable.
process.env.FARMSLOT_DEMO_POOL = '1';

const MISSING_MANIFEST = '/tmp/missing-eval-skills.json';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim();
}

function createSkillsRepo(dir: string): string {
  mkdirSync(path.join(dir, 'skills'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@farmslot.local');
  git(dir, 'config', 'user.name', 'Farmslot Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(dir, 'skills/SKILL.md'), '# Eval skill\n', 'utf8');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'skills');
  return git(dir, 'rev-parse', 'HEAD');
}

async function writeExperiment(root: string): Promise<string> {
  const baseSha = 'dddddddddddddddddddddddddddddddddddddddd';
  const headSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const referencePackagePath = path.join(root, 'reference.result-package.json');
  const referencePackage = await writeResultPackageManifest(referencePackagePath, {
    version: 1,
    kind: 'result-package',
    packageId: 'pkg-reference-skills',
    packageHash: '',
    status: 'final',
    createdAt: '2026-11-29T00:00:00.000Z',
    finalizedAt: '2026-11-29T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'family-skills',
    objectiveHash: 'objective-skills',
    taskProfile: 'fix-bug',
    source: {
      kind: 'merged-pr',
      repo: 'owner/repo',
      prNumber: 7,
      baseSha,
      headSha,
      baseRef: 'main',
      headRef: 'fix/skills',
    },
    role: 'reference',
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
      baseRef: 'main',
      baseSha,
      headRef: 'fix/skills',
      headSha,
      capturedAt: '2026-11-29T00:00:01.000Z',
      artifactPath: path.basename(root) + '/reference.diff',
      repository: 'owner/repo',
      prNumber: 7,
    },
    axes: { template: { path: 'templates/fix-bug.md' } },
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    missingData: [],
  });
  writeFileSync(
    path.join(root, 'reference.diff'),
    'diff --git a/src/value.ts b/src/value.ts\nindex 1111111..2222222 100644\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+reference\n',
    'utf8',
  );
  mkdirSync(path.join(root, 'inputs'), { recursive: true });
  writeFileSync(
    path.join(root, 'inputs/reference-pr.json'),
    JSON.stringify({ title: 'Show the latest payment.', body: 'Manual testing steps.' }),
    'utf8',
  );
  const experimentManifestPath = path.join(root, 'experiment-manifest.json');
  const manifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-skills-source',
    experimentKey: `experiment-key-skills-source-${Date.now()}`,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:01.000Z',
    project: 'farmslot-farm',
    familyId: 'eval-family-skills-source',
    case: {
      caseId: 'case-skills',
      source: referencePackage.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-skills',
      problemStatement: 'Show the latest payment in Activity.',
      referencePackageId: referencePackage.packageId,
      referencePackageHash: referencePackage.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'eval-default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  };
  await writeEvalExperimentManifest(experimentManifestPath, manifest);
  return experimentManifestPath;
}

async function expectAdmissionRefusal(params: EvalTrialStartParams, expected: RegExp) {
  await assert.rejects(
    () => evalTrialStart(params, () => {}),
    (error: Error) => {
      assert.match(error.message, /eval\.trial\.start/);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /ENOENT|unknown key/);
      return true;
    },
  );
}

test('evalTrialStart rejects malformed Skills overrides before reading the experiment', async () => {
  const base = { project: 'farmslot-farm', experimentManifestPath: MISSING_MANIFEST, axes: {} };
  await expectAdmissionRefusal(
    {
      ...base,
      // @ts-expect-error negative runtime validation: the trial accepts only the path string form.
      skillsSourceOverride: { path: '/tmp/skills' },
    },
    /skillsSourceOverride must be an absolute local path string/,
  );
  await expectAdmissionRefusal(
    { ...base, skillsSourceOverride: 'relative/skills' },
    /Invalid skillsSourceOverride path/,
  );
  await expectAdmissionRefusal(
    { ...base, skillsSourceOverride: '/tmp/skills;rm -rf /' },
    /Invalid skillsSourceOverride path/,
  );
  await expectAdmissionRefusal({ ...base, skillsRef: '--upload-pack=evil' }, /Invalid skillsRef/);
  await expectAdmissionRefusal(
    // @ts-expect-error negative runtime validation: skillsRef is a git ref string.
    { ...base, skillsRef: 7 },
    /skillsRef must be a non-empty git ref string/,
  );
});

test('evalTrialStart forwards a Skills override to run creation and keeps trials distinct', async (t) => {
  // The eval root is the manifest's grandparent: keep candidates inside this test's directory.
  const outer = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-eval-skills-')));
  const root = path.join(outer, 'case');
  mkdirSync(root);
  const runIds: string[] = [];
  const snapshots = new Set<string>();
  const previousDisableEngine = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  t.after(async () => {
    if (previousDisableEngine === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previousDisableEngine;
    for (const runId of runIds.reverse()) {
      if (getRun(runId)) {
        updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(runId);
      }
    }
    for (const snapshot of snapshots) await removeProtectedSkillsSnapshot(snapshot);
    await rm(outer, { recursive: true, force: true });
  });

  const skillsRepo = path.join(outer, 'skills-local');
  const skillsSha = createSkillsRepo(skillsRepo);
  const experimentManifestPath = await writeExperiment(root);
  const trialBase: EvalTrialStartParams = {
    project: 'farmslot-farm',
    experimentManifestPath,
    axes: { template: { path: 'templates/fix-bug.md' }, model: { name: 'gpt-5.5' } },
    label: 'skills candidate',
    runner: 'codex',
    model: 'gpt-5.5',
    transport: 'tmux',
  };

  const plain = await evalTrialStart(trialBase, () => {});
  if (plain.run) runIds.push(plain.run.id);
  assert.equal(plain.run?.skillsSourceOverride, undefined);
  assert.equal(plain.candidatePackage.templateProvenance?.skillsSourceOverride, undefined);

  const overridden = await evalTrialStart(
    { ...trialBase, skillsSourceOverride: skillsRepo },
    () => {},
  );
  if (overridden.run) runIds.push(overridden.run.id);
  const bound = overridden.run?.skillsSourceOverride;
  assert.ok(bound, 'run.create received the trial Skills override');
  snapshots.add(bound.resolvedPath);
  assert.equal(bound.mode, 'path');
  assert.equal(bound.resolvedSha, skillsSha);
  assert.equal(overridden.deduped, false);
  assert.notEqual(overridden.run?.id, plain.run?.id);
  assert.notEqual(overridden.candidateStrategyFingerprint, plain.candidateStrategyFingerprint);
  assert.notEqual(overridden.trialId, plain.trialId);
  assert.equal(overridden.run?.templateProvenance?.skillsSourceOverride?.digest, bound.digest);
  assert.equal(
    overridden.candidatePackage.templateProvenance?.skillsSourceOverride?.digest,
    bound.digest,
  );
  const inputProvenance = JSON.parse(
    await readFile(
      path.join(
        path.dirname(path.dirname(path.dirname(overridden.candidatePackagePath))),
        'inputs',
        'template-provenance.json',
      ),
      'utf8',
    ),
  ) as { skillsSourceOverride?: { digest?: string } };
  assert.equal(inputProvenance.skillsSourceOverride?.digest, bound.digest);
  // A project-owned or uploaded template reference carries no Skills stamp; the task writer
  // records the run's binding instead, so the authored handoff keeps it through finalization.
  const unstampedReference = {
    id: 'fix-bug/candidate',
    sourceId: 'eval-candidate',
    flow: 'fix-bug',
    platforms: ['cli'],
    labels: [],
    relativePath: 'fix-bug/candidate.md',
    sha256: 'c'.repeat(64),
  };
  assert.deepEqual(
    taskTemplateSkillsSource(unstampedReference, bound),
    toPortableSkillsSourceOverride(bound),
  );
  assert.equal(taskTemplateSkillsSource(unstampedReference, undefined), undefined);

  const same = await evalTrialStart({ ...trialBase, skillsSourceOverride: skillsRepo }, () => {});
  assert.equal(same.deduped, true);
  assert.equal(same.run?.id, overridden.run?.id);

  const pinned = await evalTrialStart(
    { ...trialBase, skillsSourceOverride: skillsRepo, skillsRef: 'main' },
    () => {},
  );
  if (pinned.run) runIds.push(pinned.run.id);
  const pinnedBound = pinned.run?.skillsSourceOverride;
  assert.ok(pinnedBound);
  snapshots.add(pinnedBound.resolvedPath);
  assert.equal(pinnedBound.requestedRef, 'main');
  assert.equal(pinned.deduped, false);
  assert.notEqual(pinned.candidateStrategyFingerprint, overridden.candidateStrategyFingerprint);
  assert.notEqual(pinned.run?.id, overridden.run?.id);

  // Editing the local Skills checkout changes its digest and produces a new non-deduped trial.
  writeFileSync(path.join(skillsRepo, 'SKILL.md'), '# mutated skill\n');
  const mutated = await evalTrialStart(
    { ...trialBase, skillsSourceOverride: skillsRepo },
    () => {},
  );
  if (mutated.run) runIds.push(mutated.run.id);
  if (mutated.run?.skillsSourceOverride)
    snapshots.add(mutated.run.skillsSourceOverride.resolvedPath);
  assert.equal(mutated.deduped, false);
  assert.notEqual(mutated.candidateStrategyFingerprint, overridden.candidateStrategyFingerprint);
  assert.notEqual(mutated.run?.id, overridden.run?.id);

  // An existing directory that is not a git checkout is refused by the checkout check itself.
  const notACheckout = path.join(root, 'not-a-checkout');
  mkdirSync(notACheckout);
  await assert.rejects(
    () => evalTrialStart({ ...trialBase, skillsSourceOverride: notACheckout }, () => {}),
    /is not a valid git checkout: .*not-a-checkout\.$/,
  );
});
