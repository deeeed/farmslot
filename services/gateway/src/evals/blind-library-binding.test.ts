import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
const { commitRunEvalLibraryBinding, createRun, getRun, inRunWriteTurn, updateRun } =
  await import('../runs/store.js');
const { enqueueRunWrite } = await import('../runs/store/persistence.js');
const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
const { buildRunnerSessionReloadCommand } = await import('../runners/launch-command.js');
const { runReplayStep } = await import('../methods/run/replay-step.js');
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

const inputsUnchanged = async () => {};

/** Build a trial launch and admit it, as dispatch does after its last check. */
async function admittedLaunch(id: string, worker: WorkerShellContext) {
  const dispatch = blindTrialDispatchBoundary(getRun(id), worker, inputsUnchanged);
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
  const refused = blindTrialDispatchBoundary(getRun(run.id), worker, inputsUnchanged);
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

/** Another write holds the run's queue; a save started now waits until `release`. */
async function holdRunQueue(id: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let holding = () => {};
  const started = new Promise<void>((resolve) => (holding = resolve));
  const holder = enqueueRunWrite(id, () => {
    holding();
    return gate;
  });
  await started;
  return async () => {
    release();
    await holder;
  };
}

test('a launch superseded while its save is queued never reaches disk', async (t) => {
  const run = trialRun(t);
  const worker = { projectJson, vars: makeVars({}), runDomain: 'arm-b' };
  const stale = blindTrialDispatchBoundary(getRun(run.id), worker, inputsUnchanged);
  assert.ok(stale);
  const release = await holdRunQueue(run.id);
  const saving = stale.admit();
  // An operator replay takes the run while the save is queued.
  const current = getRun(run.id);
  assert.ok(current);
  updateRun(run.id, { engineState: { ...current.engineState, generation: 2 } });
  await release();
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

test('a run superseded after its binding snapshot is built keeps its record on disk', async (t) => {
  const run = trialRun(t);
  await enqueueRunWrite(run.id, async () => {});
  const before = readFileSync(path.join(runsDir, `${run.id}.json`), 'utf8');
  assert.equal(JSON.parse(before).engineState.generation, 1);
  const bound = trialState('/synthetic', { recipeLibraryPath: armB });
  await assert.rejects(
    commitRunEvalLibraryBinding(
      run.id,
      (live) => {
        // A replay bumps the generation in memory after the snapshot's fields are taken.
        live.engineState = { ...live.engineState, generation: 2 };
        return { engineState: bound };
      },
      (live) => {
        if (live.engineState?.generation !== 1) throw new Error('superseded');
      },
      inputsUnchanged,
    ),
    /superseded/,
  );
  // Neither the stale snapshot nor a corrective rewrite was renamed into place.
  assert.equal(readFileSync(path.join(runsDir, `${run.id}.json`), 'utf8'), before);
  assert.deepEqual(
    readdirSync(runsDir).filter((name) => name.includes('.tmp.')),
    [],
  );
});

test('a config edit made while the save is queued refuses the launch and saves nothing', async (t) => {
  const run = trialRun(t);
  const config = path.join(home, `${run.id}-project.json`);
  writeFileSync(config, JSON.stringify(projectJson));
  const admittedConfig = readFileSync(config, 'utf8');
  // The dispatch's launch-input check: the config this launch was built from is still current.
  const launch = blindTrialDispatchBoundary(
    getRun(run.id),
    { projectJson, vars: makeVars({}), runDomain: 'arm-b' },
    async () => {
      if (readFileSync(config, 'utf8') !== admittedConfig)
        throw new Error('Worker launch inputs changed during preflight');
    },
  );
  assert.ok(launch);
  assert.equal(launch.boundary.recipeLibraryPath, armB);
  const release = await holdRunQueue(run.id);
  const saving = launch.admit();
  // The operator moves the project to another library while the save waits.
  writeFileSync(
    config,
    JSON.stringify({
      command_env: { domains: { 'arm-b': { set: { RECIPE_LIBRARY_PATH: pool } } } },
    }),
  );
  await release();
  await assert.rejects(saving, /inputs changed/);
  assert.equal(bindingOf(run.id), undefined);
  assert.equal(savedBindingOf(run.id), undefined);
});

test('a config edit made while the binding is being written refuses the launch and saves nothing', async (t) => {
  const run = trialRun(t);
  const config = path.join(home, `${run.id}-project.json`);
  writeFileSync(config, JSON.stringify(projectJson));
  const admittedConfig = readFileSync(config, 'utf8');
  const bound = trialState('/synthetic', { recipeLibraryPath: armB });
  await assert.rejects(
    commitRunEvalLibraryBinding(
      run.id,
      () => {
        // The operator moves the project to another library after the save has started.
        writeFileSync(
          config,
          JSON.stringify({ command_env: { set: { RECIPE_LIBRARY_PATH: pool } } }),
        );
        return { engineState: bound };
      },
      () => {},
      async () => {
        if (readFileSync(config, 'utf8') !== admittedConfig)
          throw new Error('Worker launch inputs changed during preflight');
      },
    ),
    /inputs changed/,
  );
  assert.equal(bindingOf(run.id), undefined);
  assert.equal(savedBindingOf(run.id), undefined);
  assert.deepEqual(
    readdirSync(runsDir).filter((name) => name.includes('.tmp.')),
    [],
  );
});

test('a replay takes the run only after a binding save finishes its check and rename', async (t) => {
  const run = trialRun(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let checking = () => {};
  const inCheck = new Promise<void>((resolve) => (checking = resolve));
  const bound = trialState('/synthetic', { recipeLibraryPath: armB });
  const saving = commitRunEvalLibraryBinding(
    run.id,
    () => ({ engineState: bound }),
    (live) => {
      if (live.engineState?.generation !== 1) throw new Error('superseded');
    },
    async () => {
      // The save sits between its synced write and its rename.
      checking();
      await gate;
    },
  );
  await inCheck;
  const replay = inRunWriteTurn(run.id, () => {
    const current = getRun(run.id)!;
    const generation = (current.engineState?.generation ?? 0) + 1;
    updateRun(run.id, { engineState: { ...current.engineState, generation } });
    return generation;
  });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getRun(run.id)?.engineState?.generation, 1, 'the replay waited for the save');
  } finally {
    // Teardown waits for the run's writes, so a failure must not leave this one held.
    release();
  }
  await saving;
  // The save's first visible record: the binding, under the generation it was admitted at.
  const first = JSON.parse(readFileSync(path.join(runsDir, `${run.id}.json`), 'utf8')) as Run;
  assert.equal(first.engineState?.generation, 1);
  assert.deepEqual(first.engineState?.evalExperiment?.blind?.isolation?.recipeLibraryBinding, {
    recipeLibraryPath: armB,
  });
  assert.equal(await replay, 2);
  await enqueueRunWrite(run.id, async () => {});
  assert.equal(getRun(run.id)?.engineState?.generation, 2);
  assert.deepEqual(savedBindingOf(run.id), { recipeLibraryPath: armB });
});

test('run.replay supersedes a run only in its write turn', async (t) => {
  const run = createRun({ flowType: 'dev', project: 'fixture', ticketOrPr: 'PROJ-1' });
  t.after(() => deleteTestRunIfPresent(run.id));
  updateRun(run.id, {
    status: 'human-gating',
    steps: run.steps.map((step) => ({
      ...step,
      status: step.name === 'human-gate' ? 'running' : 'done',
    })),
  });
  const generation = getRun(run.id)?.engineState?.generation ?? 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let atPlan = () => {};
  const planned = new Promise<void>((resolve) => (atPlan = resolve));
  const stop = new Error('Observed the superseded run');
  let replay: Promise<unknown> | undefined;
  try {
    replay = runReplayStep({ runId: run.id, stepName: 'human-gate' }, () => {}, {
      afterGenerationBump: async () => {
        throw stop;
      },
      // The last await before replay takes the run: a save enters its write turn here.
      afterSlotPlanning: async () => {
        void enqueueRunWrite(run.id, () => held);
        atPlan();
      },
    });
    const settled = replay.then(
      () => 'taken',
      () => 'taken',
    );
    await Promise.race([planned, replay]);
    const turn = new Promise((resolve) => setImmediate(() => resolve('waiting')));
    assert.equal(await Promise.race([settled, turn]), 'waiting', 'replay waited for the save');
    assert.equal(getRun(run.id)?.engineState?.generation ?? 0, generation);
  } finally {
    // Teardown waits for the run's writes, so a failure must not leave this one held.
    release();
  }
  await assert.rejects(replay, (error) => error === stop);
  assert.equal(getRun(run.id)?.engineState?.generation, generation + 1);
});
