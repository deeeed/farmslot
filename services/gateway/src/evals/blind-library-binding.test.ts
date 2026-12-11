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
import { after, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import { deleteTestRunIfPresent } from '../run-engine/test-fixtures.js';
import { buildRunnerSessionReloadCommand } from '../runners/launch-command.js';
import { makeVars } from '../runners/test-fixtures.js';
import { createRun, getRun, updateRun } from '../runs/store.js';
import { runsDirectory } from '../runs/store/paths.js';

import { blindTrialWorkerBoundary, withBlindTrialBoundary } from './blind-git.js';
import { blindTrialDispatchBoundary } from './blind-trial-library-binding.js';

// A test-owned run store: the failed-write cases change its permissions, never an inherited one.
const ownedRunsDir = mkdtempSync(path.join(os.tmpdir(), 'blind-library-binding-runs-'));
process.env.FARMSLOT_RUNS_DIR = ownedRunsDir;
after(() => rmSync(ownedRunsDir, { recursive: true, force: true }));

const armB = 'arm-b=/synthetic/libraries/arm-b';
const projectJson: RawProjectJson = {
  command_env: {
    set: { SHARED_SETTING: 'base' },
    domains: {
      'arm-b': {
        set: {
          RECIPE_LIBRARY_PATH: armB,
          DATABASE_URL: 'postgres://user:FAKE_SECRET@db/app',
        },
      },
      'arm-d': { set: { UNRELATED_SELECTION: 'arm-d' } },
    },
  },
};

function blindRun(capsulePath: string, recipeLibraryPath?: string): Run {
  return {
    id: 'trial',
    familyId: 'family',
    parentRunId: null,
    lane: 'comparison',
    flowType: 'dev',
    project: 'fixture',
    domain: 'arm-b',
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
    engineState: {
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
            ...(recipeLibraryPath ? { recipeLibraryBinding: { recipeLibraryPath } } : {}),
          },
        },
      },
    },
  };
}

function admittedEnvironment(command: string): string {
  return command.slice(
    command.indexOf('/usr/bin/env -i'),
    command.indexOf('/usr/bin/sandbox-exec'),
  );
}

test('a retained reload keeps the frozen library binding over pool values', () => {
  const boundary = blindTrialWorkerBoundary(blindRun('/synthetic/capsule', armB));
  assert.equal(boundary?.recipeLibraryPath, armB);
  const vars = makeVars({
    dispatchCmd: '',
    machineEnv: { RECIPE_LIBRARY_PATH: 'all=/synthetic/libraries' },
  });
  const reload = buildRunnerSessionReloadCommand(vars, 'claude', null, 'sess-1', {
    blindTrialBoundary: boundary,
  });
  const admitted = admittedEnvironment(reload);
  assert.ok(admitted.includes(`'RECIPE_LIBRARY_PATH=${armB}'`), admitted);
  assert.ok(!admitted.includes('${RECIPE_LIBRARY_PATH+'), admitted);
  // Without a frozen binding the name stays an ordinary passthrough.
  const legacy = withBlindTrialBoundary('true', { capsule: '/synthetic/capsule', baseSha: 'a' });
  assert.ok(admittedEnvironment(legacy).includes('${RECIPE_LIBRARY_PATH+'), legacy);
});

test(
  'a blind worker receives its frozen library binding and nothing else from the project',
  { skip: process.platform !== 'darwin' && 'sandbox-exec is macOS only' },
  () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'blind-library-binding-'));
    try {
      const boundary = path.join(root, 'boundary');
      mkdirSync(path.join(boundary, 'bin'), { recursive: true });
      mkdirSync(path.join(root, 'tmp'));
      symlinkSync(path.join(root, 'tmp'), path.join(boundary, 'tmp'));
      writeFileSync(path.join(boundary, 'sandbox.sb'), '(version 1)\n(allow default)\n');
      const trialBoundary = blindTrialWorkerBoundary(blindRun(root, armB));
      assert.ok(trialBoundary);
      const worker = withBlindTrialBoundary(
        // Names and the library value only; no credential value prints.
        `/usr/bin/env | /usr/bin/cut -d= -f1; echo "path=$RECIPE_LIBRARY_PATH"`,
        trialBoundary,
      );
      assert.ok(!worker.includes('FAKE_SECRET'), worker);
      // A retained launch: no project overlay, a pool value for an allowlisted name.
      const result = spawnSync('/bin/sh', ['-c', worker], {
        env: {
          PATH: '/usr/bin:/bin',
          HOME: root,
          UNDECLARED_SETTING: 'ambient',
          RECIPE_LIBRARY_PATH: 'all=/synthetic/libraries',
          DATABASE_URL: 'postgres://user:FAKE_SECRET@db/app',
        },
        encoding: 'utf8',
        timeout: 4500,
      });
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trim().split('\n');
      assert.ok(lines.includes(`path=${armB}`), result.stdout);
      for (const dropped of ['UNDECLARED_SETTING', 'SHARED_SETTING', 'DATABASE_URL'])
        assert.ok(!lines.includes(dropped), `${dropped} reached the worker`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function trialRun(t: { after: (fn: () => void) => void }, domain = 'arm-b'): Run {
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
  return updateRun(run.id, { domain, engineState: blindRun('/synthetic').engineState });
}

const isolationOf = (id: string) => getRun(id)?.engineState?.evalExperiment?.blind?.isolation;
const canFailWrites = process.getuid?.() !== 0;

async function withReadOnlyRunsDir<T>(action: () => Promise<T>): Promise<T> {
  assert.equal(runsDirectory(), ownedRunsDir);
  mkdirSync(ownedRunsDir, { recursive: true });
  chmodSync(ownedRunsDir, 0o500);
  try {
    return await action();
  } finally {
    chmodSync(ownedRunsDir, 0o700);
  }
}

test('the first trial launch freezes only its library binding and retained launches keep it', async (t) => {
  const run = trialRun(t);
  const worker = {
    projectJson,
    vars: makeVars({ domain: 'arm-c' }),
    runDomain: 'arm-b',
    taskLibraries: new Map([['arm-b', '/pinned/arm-b']]),
  };
  if (canFailWrites) {
    // A failed write leaves nothing frozen in memory, so the retry below persists again.
    await withReadOnlyRunsDir(() =>
      assert.rejects(blindTrialDispatchBoundary(getRun(run.id), worker)),
    );
    assert.equal(isolationOf(run.id)?.recipeLibraryBinding, undefined);
  }
  const pinned = 'arm-b=/pinned/arm-b';
  const first = await blindTrialDispatchBoundary(getRun(run.id), worker);
  assert.equal(first?.recipeLibraryPath, pinned);
  assert.deepEqual(isolationOf(run.id)?.recipeLibraryBinding, { recipeLibraryPath: pinned });
  // The awaited write reached the run file a restarted gateway recovers from, with no other project value.
  const raw = readFileSync(path.join(ownedRunsDir, `${run.id}.json`), 'utf8');
  const onDisk: Run = JSON.parse(raw);
  assert.deepEqual(onDisk.engineState?.evalExperiment?.blind?.isolation?.recipeLibraryBinding, {
    recipeLibraryPath: pinned,
  });
  assert.ok(!raw.includes('FAKE_SECRET'));
  const changed: RawProjectJson = {
    command_env: { domains: { 'arm-b': { set: { RECIPE_LIBRARY_PATH: 'all=/libraries' } } } },
  };
  const retained = await blindTrialDispatchBoundary(getRun(run.id), {
    ...worker,
    projectJson: changed,
  });
  assert.equal(retained?.recipeLibraryPath, pinned);
});

test('a domain without a library selection freezes an empty binding that stays final', async (t) => {
  const run = trialRun(t, 'arm-d');
  const worker = { projectJson, vars: makeVars({}), runDomain: 'arm-d' };
  const first = await blindTrialDispatchBoundary(getRun(run.id), worker);
  assert.equal(first?.recipeLibraryPath, undefined);
  assert.deepEqual(isolationOf(run.id)?.recipeLibraryBinding, {});
  const later = await blindTrialDispatchBoundary(getRun(run.id), {
    ...worker,
    projectJson: { command_env: { set: { RECIPE_LIBRARY_PATH: 'all=/libraries' } } },
  });
  assert.equal(later?.recipeLibraryPath, undefined);
});

test(
  'a failed freeze never rolls back a newer owner of the run',
  { skip: !canFailWrites && 'root ignores directory permissions' },
  async (t) => {
    const run = trialRun(t);
    const worker = { projectJson, vars: makeVars({}), runDomain: 'arm-b' };
    await withReadOnlyRunsDir(async () => {
      const pending = blindTrialDispatchBoundary(getRun(run.id), worker);
      // An operator replay takes the run while the write is in flight.
      const current = getRun(run.id);
      assert.ok(current);
      updateRun(run.id, { engineState: { ...current.engineState, generation: 2 } });
      await assert.rejects(pending);
    });
    assert.equal(getRun(run.id)?.engineState?.generation, 2);
    assert.deepEqual(isolationOf(run.id)?.recipeLibraryBinding, { recipeLibraryPath: armB });
  },
);
