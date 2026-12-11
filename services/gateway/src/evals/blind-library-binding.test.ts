import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import type { EvalTrialIsolation, Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import type { WorkerShellContext } from '../runners/launch-command.js';

// A test-owned Farmslot home and run store, checked before any run exists, so the
// failed-write cases change permissions only here and no fixture reaches a live store.
const home = mkdtempSync(path.join(os.tmpdir(), 'blind-library-binding-'));
const runsDir = path.join(home, 'runs');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: home,
  FARMSLOT_RUNS_DIR: runsDir,
});
after(() => rmSync(home, { recursive: true, force: true }));
const { runsDirectory } = await import('../runs/store/paths.js');
assert.equal(runsDirectory(), runsDir);
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { enqueueRunWrite } = await import('../runs/store/persistence.js');
const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
const { buildRunnerSessionReloadCommand } = await import('../runners/launch-command.js');
const { makeVars } = await import('../runners/test-fixtures.js');
const { blindTrialWorkerBoundary, withBlindTrialBoundary } = await import('./blind-git.js');
const { blindTrialDispatchBoundary } = await import('./blind-trial-library-binding.js');

const armB = 'arm-b=/synthetic/libraries/arm-b';
const pool = 'all=/synthetic/libraries';
const projectJson: RawProjectJson = {
  command_env: {
    set: { SHARED_SETTING: 'base' },
    domains: {
      'arm-b': {
        set: { RECIPE_LIBRARY_PATH: armB, DATABASE_URL: 'postgres://user:FAKE_SECRET@db/app' },
      },
      'arm-d': { set: { UNRELATED_SELECTION: 'arm-d' } },
    },
  },
};

function trialState(
  capsulePath: string,
  recipeLibraryBinding?: EvalTrialIsolation['recipeLibraryBinding'],
): Run['engineState'] {
  return {
    generation: 1,
    evalExperiment: {
      experimentId: 'experiment',
      experimentKey: 'key',
      experimentManifestPath: '/synthetic/experiment.json',
      packagePath: '/synthetic/candidate.json',
      candidateStrategyFingerprint: 'fingerprint',
      trialId: 'trial',
      blind: {
        version: 1,
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: ['b'.repeat(40)],
        referencePatchId: 'reference',
        forbiddenInputs: [],
        isolation: {
          slotId: 'owned',
          slotEpoch: 7,
          capsulePath,
          repoKey: 'd'.repeat(64),
          verifiedAt: 'now',
          ...(recipeLibraryBinding ? { recipeLibraryBinding } : {}),
        },
      },
    },
  };
}

function boundaryFor(binding?: EvalTrialIsolation['recipeLibraryBinding'], capsule = '/synthetic') {
  const run: Run = {
    id: 'trial',
    familyId: 'family',
    parentRunId: null,
    lane: 'comparison',
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'EVAL-fixture',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    status: 'monitoring',
    slotId: 'owned',
    branch: 'eval/candidate',
    engineState: trialState(capsule, binding),
  };
  const boundary = blindTrialWorkerBoundary(run);
  assert.ok(boundary);
  return boundary;
}

const admitted = (command: string) =>
  command.slice(command.indexOf('/usr/bin/env -i'), command.indexOf('/usr/bin/sandbox-exec'));

test('a saved binding is a literal, a saved absence admits none, a legacy trial passes through', () => {
  const vars = makeVars({ dispatchCmd: '', machineEnv: { RECIPE_LIBRARY_PATH: pool } });
  const reload = (binding?: EvalTrialIsolation['recipeLibraryBinding']) =>
    admitted(
      buildRunnerSessionReloadCommand(vars, 'claude', null, 'sess-1', {
        blindTrialBoundary: boundaryFor(binding),
      }),
    );
  const literal = reload({ recipeLibraryPath: armB });
  assert.ok(literal.includes(`'RECIPE_LIBRARY_PATH=${armB}'`), literal);
  assert.ok(!literal.includes('${RECIPE_LIBRARY_PATH+'), literal);
  const none = reload({ recipeLibraryPath: null });
  assert.ok(!none.includes('RECIPE_LIBRARY_PATH'), none);
  assert.ok(reload().includes('${RECIPE_LIBRARY_PATH+'));
});

test(
  'a blind worker gets its saved arm, or no library, and nothing else from the project',
  { skip: process.platform !== 'darwin' && 'sandbox-exec is macOS only' },
  () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'blind-library-capsule-'));
    try {
      const boundary = path.join(root, 'boundary');
      mkdirSync(path.join(boundary, 'bin'), { recursive: true });
      mkdirSync(path.join(root, 'tmp'));
      symlinkSync(path.join(root, 'tmp'), path.join(boundary, 'tmp'));
      writeFileSync(path.join(boundary, 'sandbox.sb'), '(version 1)\n(allow default)\n');
      const run = (binding: EvalTrialIsolation['recipeLibraryBinding']) => {
        const worker = withBlindTrialBoundary(
          // Names and the library value only; no credential value prints.
          `/usr/bin/env | /usr/bin/cut -d= -f1; echo "path=\${RECIPE_LIBRARY_PATH-unset}"`,
          boundaryFor(binding, root),
        );
        assert.ok(!worker.includes('FAKE_SECRET'), worker);
        // A retained launch: no project overlay, a pool value for an admitted name.
        const result = spawnSync('/bin/sh', ['-c', worker], {
          env: {
            PATH: '/usr/bin:/bin',
            HOME: root,
            UNDECLARED_SETTING: 'ambient',
            RECIPE_LIBRARY_PATH: pool,
            DATABASE_URL: 'postgres://user:FAKE_SECRET@db/app',
          },
          encoding: 'utf8',
          timeout: 2000,
        });
        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.trim().split('\n');
        for (const dropped of ['UNDECLARED_SETTING', 'SHARED_SETTING', 'DATABASE_URL'])
          assert.ok(!lines.includes(dropped), `${dropped} reached the worker`);
        return lines;
      };
      assert.ok(run({ recipeLibraryPath: armB }).includes(`path=${armB}`));
      assert.ok(run({ recipeLibraryPath: null }).includes('path=unset'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function trialRun(t: TestContext, domain = 'arm-b'): Run {
  const run = createRun({
    project: 'blind-env-fixture',
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'EVAL-fixture',
    completionPolicy: 'artifact-only',
    lane: 'comparison',
    variant: 'blind-env',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  return updateRun(run.id, { domain, engineState: trialState('/synthetic') });
}

const bindingOf = (id: string) =>
  getRun(id)?.engineState?.evalExperiment?.blind?.isolation?.recipeLibraryBinding;
const savedBindingOf = (id: string) => {
  const raw = readFileSync(path.join(runsDir, `${id}.json`), 'utf8');
  assert.ok(!raw.includes('FAKE_SECRET'));
  const run: Run = JSON.parse(raw);
  return run.engineState?.evalExperiment?.blind?.isolation?.recipeLibraryBinding;
};
const canFailWrites = process.getuid?.() !== 0;

async function withReadOnlyRunsDir<T>(action: () => Promise<T>): Promise<T> {
  assert.equal(runsDirectory(), runsDir);
  mkdirSync(runsDir, { recursive: true });
  chmodSync(runsDir, 0o500);
  try {
    return await action();
  } finally {
    chmodSync(runsDir, 0o700);
  }
}

/** Build a trial launch and admit it, as dispatch does after its last check. */
async function admittedLaunch(id: string, worker: WorkerShellContext) {
  const dispatch = blindTrialDispatchBoundary(getRun(id), worker);
  assert.ok(dispatch);
  await dispatch.admit();
  return dispatch.boundary;
}

test('a launch saves its library binding only once admitted', async (t) => {
  const run = trialRun(t);
  const worker = {
    projectJson,
    vars: makeVars({ domain: 'arm-c' }),
    runDomain: 'arm-b',
    taskLibraries: new Map([['arm-b', '/pinned/arm-b']]),
  };
  const pinned = 'arm-b=/pinned/arm-b';
  // Preflight refuses this launch: the project moved to another arm before respawn.
  const refused = blindTrialDispatchBoundary(getRun(run.id), worker);
  assert.ok(refused);
  assert.equal(refused.boundary.recipeLibraryPath, pinned);
  assert.equal(bindingOf(run.id), undefined);
  if (canFailWrites) {
    await withReadOnlyRunsDir(() => assert.rejects(admittedLaunch(run.id, worker)));
    assert.equal(bindingOf(run.id), undefined);
  }
  // The retry is built from the new config, and its arm is the one saved.
  const armB: RawProjectJson = {
    command_env: { domains: { 'arm-b': { set: { RECIPE_LIBRARY_PATH: pool } } } },
  };
  const retry = await admittedLaunch(run.id, {
    ...worker,
    projectJson: armB,
    taskLibraries: undefined,
  });
  assert.equal(retry.recipeLibraryPath, pool);
  assert.deepEqual(bindingOf(run.id), { recipeLibraryPath: pool });
  assert.deepEqual(savedBindingOf(run.id), { recipeLibraryPath: pool });
  // The refused launch can never land its arm afterwards.
  await assert.rejects(refused.admit(), /already saved another recipe library/);
  assert.deepEqual(savedBindingOf(run.id), { recipeLibraryPath: pool });
  // Every later launch keeps the saved arm, whatever the config says now.
  const later = await admittedLaunch(run.id, worker);
  assert.equal(later.recipeLibraryPath, pool);
});

test('a domain without a library selection saves an absence that later values cannot fill', async (t) => {
  const run = trialRun(t, 'arm-d');
  const worker = { projectJson, vars: makeVars({}), runDomain: 'arm-d' };
  const first = await admittedLaunch(run.id, worker);
  assert.equal(first.recipeLibraryPath, null);
  assert.deepEqual(savedBindingOf(run.id), { recipeLibraryPath: null });
  const later = await admittedLaunch(run.id, {
    ...worker,
    projectJson: { command_env: { set: { RECIPE_LIBRARY_PATH: pool } } },
  });
  assert.equal(later.recipeLibraryPath, null);
});

test('a launch superseded while its save is queued never reaches disk', async (t) => {
  const run = trialRun(t);
  const worker = { projectJson, vars: makeVars({}), runDomain: 'arm-b' };
  const stale = blindTrialDispatchBoundary(getRun(run.id), worker);
  assert.ok(stale);
  // Another write holds the run's queue, so the stale save waits behind it.
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let holding = () => {};
  const started = new Promise<void>((resolve) => (holding = resolve));
  const holder = enqueueRunWrite(run.id, () => {
    holding();
    return gate;
  });
  await started;
  const saving = stale.admit();
  // An operator replay takes the run while the save is queued.
  const current = getRun(run.id);
  assert.ok(current);
  updateRun(run.id, { engineState: { ...current.engineState, generation: 2 } });
  release();
  await holder;
  await assert.rejects(saving, /superseded/);
  // The durable record at the refused write, before any replacement dispatch runs.
  assert.equal(savedBindingOf(run.id), undefined);
  assert.equal(bindingOf(run.id), undefined);
  const replacement = await admittedLaunch(run.id, {
    ...worker,
    projectJson: { command_env: { domains: { 'arm-b': { set: { RECIPE_LIBRARY_PATH: pool } } } } },
  });
  assert.equal(replacement.recipeLibraryPath, pool);
  assert.deepEqual(savedBindingOf(run.id), { recipeLibraryPath: pool });
});
