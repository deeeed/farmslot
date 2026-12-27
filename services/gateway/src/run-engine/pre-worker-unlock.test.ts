// A blind eval's `pre_worker_unlock` hook runs in prepare, the same way whatever recipe libraries
// the worker gets. Any other prepare of the same project ignores it.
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

const root = mkdtempSync(path.join(os.tmpdir(), 'pre-worker-unlock-'));
after(() => rmSync(root, { recursive: true, force: true }));
const pack = path.join(root, 'farmslot-farm');
cpSync(fileURLToPath(new URL('../../../../projects/farmslot-farm', import.meta.url)), pack, {
  recursive: true,
});
const projectJson = path.join(pack, 'project.json');
const project = JSON.parse(readFileSync(projectJson, 'utf8'));
const calls = path.join(root, 'calls');
/** The hook records where it ran, prepare's own variables, and whatever would tell two arms apart. */
const RECORD = `printf '%s\\n' "$PWD|{{slot_id}}|$FARMSLOT_PREPARE_PROFILE|$FARMSLOT_FLOW_TYPE|\${FARMSLOT_BLIND_TRIAL-}|\${MM_HARNESS_LIBRARIES-}|\${RECIPE_LIBRARY_SELECTION-}" >> '${calls}'`;
const declareHook = (hook: string, hooks: Record<string, string> = {}) =>
  writeFileSync(
    projectJson,
    JSON.stringify({
      ...project,
      hooks: { ...project.hooks, pre_worker_unlock: hook, ...hooks },
      prepare: {
        ...project.prepare,
        profiles: { ...project.prepare.profiles, 'git-only': { phases: ['git'] } },
      },
    }),
  );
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

const libraries = (names: string[]) => ({
  requested: names,
  resolved: [],
  harnessLibraries: names.join(),
});

async function prepareFor(
  t: TestContext,
  label: string,
  recipeLibraries?: string[],
  prepareProfile = 'typecheck',
  taskFile?: string,
) {
  const { slotId, slotRepo, mainHead } = await stackFixture(t, `unlock-${label}`, 48_818);
  mockPrepareCommand(
    t,
    async (): Promise<ExecResult> => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }),
  );
  const run = createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    slotId,
    ticketOrPr: `unlock ${label}`,
    ...(taskFile ? { taskFile } : {}),
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  if (recipeLibraries)
    updateRun(run.id, {
      engineState: {
        evalExperiment: {
          experimentId: 'e',
          experimentKey: 'k',
          experimentManifestPath: path.join(root, 'experiment.json'),
          packagePath: path.join(root, 'package.json'),
          candidateStrategyFingerprint: 'f',
          trialId: run.id,
          recipeLibraries: libraries(recipeLibraries),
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
  rmSync(calls, { force: true });
  const steps: string[] = [];
  const prepared = slotPrepare(
    { slotId, branch: 'main', prepareProfile, flowType: 'dev', runId: run.id },
    (_event, payload) => {
      if (payload && typeof payload === 'object' && 'name' in payload)
        steps.push(String(payload.name));
    },
  );
  const recorded = () =>
    existsSync(calls)
      ? readFileSync(calls, 'utf8').replaceAll(slotRepo, '<repo>').replaceAll(slotId, '<slot>')
      : '';
  return { prepared, recorded, steps, slotRepo, run: () => getRun(run.id)! };
}

// Each arm is held to the same record, so the hook cannot see which one it prepares.
for (const [label, selection] of [
  ['skills-only', []],
  ['full-recipes', ['core']],
] as const) {
  test(
    `a blind ${label} prepare runs the unlock hook once, after health`,
    needsTmuxSandbox,
    async (t) => {
      declareHook(RECORD);
      const arm = await prepareFor(t, label, [...selection]);
      assert.equal((await arm.prepared).prepared, true);
      assert.equal(arm.recorded().replace('/private', ''), '<repo>|<slot>|typecheck|dev|||\n');
      assert.ok(arm.steps.lastIndexOf('health') < arm.steps.indexOf('pre_worker_unlock'));
    },
  );
}

test('a run outside a blind eval ignores the unlock hook', needsTmuxSandbox, async (t) => {
  declareHook(RECORD);
  const standard = await prepareFor(t, 'standard');
  assert.equal((await standard.prepared).prepared, true);
  assert.equal(standard.recorded(), '');
  assert.ok(!standard.steps.includes('pre_worker_unlock'));
});

test(
  'a failed unlock fails the blind prepare, so no worker starts on a locked app',
  needsTmuxSandbox,
  async (t) => {
    declareHook('echo still locked; exit 3');
    const arm = await prepareFor(t, 'locked', []);
    await assert.rejects(arm.prepared, {
      message: /Pre-worker unlock failed: unlock hook exited 3: still locked/,
      failedPhase: 'pre_worker_unlock',
    });
  },
);

test(
  'an unlock that edits a tracked file fails even a git-only prepare',
  needsTmuxSandbox,
  async (t) => {
    declareHook('echo edited >> README.md');
    const arm = await prepareFor(t, 'git-only', [], 'git-only');
    await assert.rejects(arm.prepared, /pre_worker_unlock[\s\S]*README\.md/);
  },
);

// The unlock hook installs the harness too, as a provider's own commands may.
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
      const install = `mkdir -p {{repo}}/${bin} && touch {{repo}}/${bin}`;
      declareHook(`${install}/from-unlock`, {
        recipe_harness_install: `${install}/mm-harness`,
        recipe_harness_verify: `test -f {{repo}}/${bin}/mm-harness`,
        recipe_harness_cleanup: 'rm -rf {{repo}}/temp/recipe/harness',
      });
      const arm = await prepareFor(
        t,
        `harness-${selection.length}`,
        [...selection],
        'typecheck',
        path.join(root, 'tasks/dev/harness/TASK.md'),
      );
      await arm.prepared;
      const installed = (name: string) => existsSync(path.join(arm.slotRepo, bin, name));
      assert.equal(installed('mm-harness'), kept);
      assert.equal(installed('from-unlock'), true);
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
