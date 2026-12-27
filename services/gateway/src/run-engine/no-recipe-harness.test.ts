// A no-recipe trial's checkout gets no recipe harness, neither from prepare nor from a project hook
// that installs one before the worker starts.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ExecResult } from '@farmslot/protocol';

import '../core/hermetic-git.test-support.js';
import '../core/private-pool.test-support.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'no-recipe-harness-'));
after(() => rmSync(root, { recursive: true, force: true }));
const pack = path.join(root, 'farmslot-farm');
cpSync(fileURLToPath(new URL('../../../../projects/farmslot-farm', import.meta.url)), pack, {
  recursive: true,
});
const projectJson = path.join(pack, 'project.json');
const project = JSON.parse(readFileSync(projectJson, 'utf8'));
process.env.FARMSLOT_PROJECTS_DIR = root;

const realHealth = await import('../methods/slot/prepare-health.js');
mock.module('../methods/slot/prepare-health.js', {
  namedExports: { ...realHealth, verifyPrepareHealth: async () => 'OK' },
});
const { mockPrepareCommand, needsTmuxSandbox, slotPrepare, stackFixture } =
  await import('./stack-base-prepare.test-support.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
const { readResultPackageManifest, writeResultPackageManifest } =
  await import('../evals/package-store.js');
const { removeUnselectedRecipeHarness } = await import('../evals/no-recipe-checkout.js');
const { executeEvalHarnessLifecycle } = await import('./eval-harness-lifecycle.js');
const { makeEvalResultPackage } = await import('./test-fixtures.js');

async function prepareFor(t: TestContext, recipeLibraries: string[], taskFile: string) {
  const label = `harness-${recipeLibraries.length}`;
  const { slotId, slotRepo, mainHead } = await stackFixture(t, label, 48_818);
  mockPrepareCommand(
    t,
    async (): Promise<ExecResult> => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }),
  );
  const run = createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    slotId,
    ticketOrPr: label,
    taskFile,
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  updateRun(run.id, {
    engineState: {
      evalExperiment: {
        experimentId: 'e',
        experimentKey: 'k',
        experimentManifestPath: path.join(root, 'experiment.json'),
        packagePath: path.join(root, 'package.json'),
        candidateStrategyFingerprint: 'f',
        trialId: run.id,
        recipeLibraries: {
          requested: recipeLibraries,
          resolved: [],
          harnessLibraries: recipeLibraries.join(),
        },
        blind: {
          version: 1,
          baseSha: mainHead,
          problemDigest: 'problem',
          referenceCommits: [],
          referencePatchId: 'reference',
          forbiddenInputs: [],
        },
      },
    },
  });
  await slotPrepare(
    { slotId, branch: 'main', prepareProfile: 'typecheck', flowType: 'dev', runId: run.id },
    () => {},
  );
  return { slotRepo, run: () => getRun(run.id)! };
}

for (const selection of [[], ['core']]) {
  const kept = selection.length > 0;
  test(
    `a worker with recipeLibraries [${selection}] starts ${kept ? 'with' : 'without'} the harness in its checkout`,
    needsTmuxSandbox,
    async (t) => {
      const source = path.join(root, 'harness-source');
      mkdirSync(source, { recursive: true });
      writeFileSync(path.join(source, 'package.json'), '{}');
      const packagePath = path.join(root, 'package.json');
      await writeResultPackageManifest(
        packagePath,
        makeEvalResultPackage({
          axes: { harness: { path: source } },
          missingData: ['harness-install-pending', 'harness-verify-pending'],
        }),
      );
      t.after(() => rmSync(packagePath));
      const bin = 'temp/recipe/harness/mobile/runner/bin';
      const install = (name: string) => `mkdir -p {{repo}}/${bin} && touch {{repo}}/${bin}/${name}`;
      writeFileSync(
        projectJson,
        JSON.stringify({
          ...project,
          hooks: {
            ...project.hooks,
            pre_worker_unlock: install('from-unlock'),
            recipe_harness_install: install('mm-harness'),
            recipe_harness_verify: `test -f {{repo}}/${bin}/mm-harness`,
            recipe_harness_cleanup: 'rm -rf {{repo}}/temp/recipe/harness',
          },
        }),
      );
      const arm = await prepareFor(t, [...selection], path.join(root, 'tasks/dev/harness/TASK.md'));
      const installed = (name: string) => existsSync(path.join(arm.slotRepo, bin, name));
      assert.equal(installed('mm-harness'), kept);
      // The unlock hook waits for dispatch, where the app runs. It may install the harness too.
      assert.equal(installed('from-unlock'), false);
      mkdirSync(path.join(arm.slotRepo, bin), { recursive: true });
      writeFileSync(path.join(arm.slotRepo, bin, 'from-unlock'), '');
      await executeEvalHarnessLifecycle(arm.run(), 'verify');
      await removeUnselectedRecipeHarness(arm.run());
      assert.equal(installed('mm-harness'), kept);
      assert.equal(existsSync(path.join(arm.slotRepo, 'temp/recipe/harness')), kept);
      await executeEvalHarnessLifecycle(arm.run(), 'cleanup');
      const { harnessLifecycle, missingData } = await readResultPackageManifest(packagePath);
      const status = kept ? 'passed' : 'skipped';
      assert.equal(harnessLifecycle?.installStatus, status);
      assert.equal(harnessLifecycle?.verifyStatus, status);
      assert.equal(harnessLifecycle?.cleanupStatus, status);
      assert.deepEqual(missingData, []);
    },
  );
}
