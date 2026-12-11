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
import { test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import { blindProjectEnvironment } from '../core/project-env.js';
import { deleteTestRunIfPresent } from '../run-engine/test-fixtures.js';
import { buildRunnerSessionReloadCommand } from '../runners/launch-command.js';
import { makeVars } from '../runners/test-fixtures.js';
import { createRun, getRun, updateRun } from '../runs/store.js';
import { runsDirectory } from '../runs/store/paths.js';

import { blindTrialWorkerBoundary, withBlindTrialBoundary } from './blind-git.js';
import { blindTrialDispatchBoundary } from './blind-trial-project-environment.js';

const projectJson: RawProjectJson = {
  command_env: {
    set: { SHARED_SETTING: 'base' },
    domains: {
      'arm-b': {
        set: {
          RECIPE_LIBRARY_PATH: 'arm-b=/synthetic/libraries/arm-b',
          RECIPE_LIBRARY_SELECTION: 'arm-b',
          ARM_SERVICE_TOKEN: 'FAKE_SECRET-domain-token',
          PGPASSWORD: 'FAKE_SECRET-db-password',
          NODE_OPTIONS: '--require=/synthetic/hook.js',
        },
        blind_environment: [
          'RECIPE_LIBRARY_PATH',
          'RECIPE_LIBRARY_SELECTION',
          'ARM_SERVICE_TOKEN',
          'NODE_OPTIONS',
          'UNSET_SELECTION',
        ],
      },
      'arm-c': {
        set: { OTHER_ARM_SELECTION: 'arm-c' },
        blind_environment: ['OTHER_ARM_SELECTION'],
      },
      'arm-d': { set: { UNLISTED_SELECTION: 'arm-d' } },
    },
  },
};

function blindRun(
  capsulePath: string,
  domain: string,
  projectEnvironment?: Record<string, string>,
): Run {
  return {
    id: 'trial',
    familyId: 'family',
    parentRunId: null,
    lane: 'comparison',
    flowType: 'dev',
    project: 'fixture',
    domain,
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
            ...(projectEnvironment ? { projectEnvironment } : {}),
          },
        },
      },
    },
  };
}

const armB = {
  RECIPE_LIBRARY_PATH: 'arm-b=/synthetic/libraries/arm-b',
  RECIPE_LIBRARY_SELECTION: 'arm-b',
};

test('blind project environment keeps only listed, non-credential, non-capsule overlay values', () => {
  assert.deepEqual(blindProjectEnvironment(projectJson, { domain: 'arm-b' }), armB);
  assert.deepEqual(blindProjectEnvironment(projectJson, { domain: 'arm-c' }), {
    OTHER_ARM_SELECTION: 'arm-c',
  });
  assert.deepEqual(blindProjectEnvironment(projectJson, { domain: 'arm-d' }), {});
  assert.deepEqual(blindProjectEnvironment(projectJson, {}), {});
  assert.deepEqual(blindProjectEnvironment({}, { domain: 'arm-b' }), {});
  // Values resolve as the worker launch resolves them.
  assert.equal(
    blindProjectEnvironment(projectJson, {
      domain: 'arm-b',
      expandDomainValue: (value) => value.replace('/synthetic', '/slot'),
    }).RECIPE_LIBRARY_PATH,
    'arm-b=/slot/libraries/arm-b',
  );
});

test('a retained reload keeps the frozen arm over pool values without the project overlay', () => {
  const boundary = blindTrialWorkerBoundary(blindRun('/synthetic/capsule', 'arm-b', armB));
  assert.deepEqual(boundary?.projectEnvironment, armB);
  const vars = makeVars({
    dispatchCmd: '',
    machineEnv: { RECIPE_LIBRARY_PATH: 'all=/synthetic/libraries' },
  });
  const reload = buildRunnerSessionReloadCommand(vars, 'claude', null, 'sess-1', {
    blindTrialBoundary: boundary,
  });
  const admitted = reload.slice(
    reload.indexOf('/usr/bin/env -i'),
    reload.indexOf('/usr/bin/sandbox-exec'),
  );
  assert.ok(admitted.includes(`'RECIPE_LIBRARY_PATH=${armB.RECIPE_LIBRARY_PATH}'`), admitted);
  assert.ok(admitted.includes("'RECIPE_LIBRARY_SELECTION=arm-b'"), admitted);
  assert.ok(!admitted.includes('${RECIPE_LIBRARY_PATH+'), admitted);
});

test('frozen project values never replace a name the capsule sets itself', () => {
  const owned: RawProjectJson = {
    command_env: {
      domains: {
        arm: {
          set: { CDP_PORT: '9222', ZDOTDIR: '/synthetic/home', RECIPE_LIBRARY_SELECTION: 'arm' },
          blind_environment: ['CDP_PORT', 'ZDOTDIR', 'RECIPE_LIBRARY_SELECTION'],
        },
      },
    },
  };
  assert.deepEqual(blindProjectEnvironment(owned, { domain: 'arm' }), {
    RECIPE_LIBRARY_SELECTION: 'arm',
  });
  // A record frozen before a name became capsule-owned still cannot override it.
  const worker = withBlindTrialBoundary('true', {
    capsule: '/synthetic/capsule',
    baseSha: 'a'.repeat(40),
    browserCdpPort: 9400,
    projectEnvironment: {
      CDP_PORT: '9222',
      ZDOTDIR: '/synthetic/home',
      RECIPE_LIBRARY_SELECTION: 'arm',
    },
  });
  const admitted = worker.slice(
    worker.indexOf('/usr/bin/env -i'),
    worker.indexOf('/usr/bin/sandbox-exec'),
  );
  assert.ok(worker.includes("CDP_PORT='9400'"), worker);
  assert.ok(admitted.includes('${CDP_PORT+"CDP_PORT=$CDP_PORT"}'), admitted);
  assert.ok(admitted.includes('${ZDOTDIR+"ZDOTDIR=$ZDOTDIR"}'), admitted);
  assert.ok(!admitted.includes("'CDP_PORT=9222'"), admitted);
  assert.ok(!admitted.includes("'ZDOTDIR="), admitted);
  assert.ok(admitted.includes("'RECIPE_LIBRARY_SELECTION=arm'"), admitted);
});

test(
  'a blind worker receives its frozen library selection and still loses undeclared names',
  { skip: process.platform !== 'darwin' && 'sandbox-exec is macOS only' },
  () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'blind-project-env-'));
    try {
      const boundary = path.join(root, 'boundary');
      mkdirSync(path.join(boundary, 'bin'), { recursive: true });
      mkdirSync(path.join(root, 'tmp'));
      symlinkSync(path.join(root, 'tmp'), path.join(boundary, 'tmp'));
      writeFileSync(path.join(boundary, 'sandbox.sb'), '(version 1)\n(allow default)\n');
      const trialBoundary = blindTrialWorkerBoundary(
        blindRun(root, 'arm-b', blindProjectEnvironment(projectJson, { domain: 'arm-b' })),
      );
      assert.ok(trialBoundary);
      const worker = withBlindTrialBoundary(
        // Names and the selection values only; no credential value prints.
        `/usr/bin/env | /usr/bin/cut -d= -f1; echo "selection=$RECIPE_LIBRARY_SELECTION"; echo "path=$RECIPE_LIBRARY_PATH"`,
        trialBoundary,
      );
      // A retained launch: no project overlay, a pool value for an allowlisted name.
      const result = spawnSync('/bin/sh', ['-c', worker], {
        env: {
          PATH: '/usr/bin:/bin',
          HOME: root,
          UNDECLARED_SETTING: 'ambient',
          RECIPE_LIBRARY_PATH: 'all=/synthetic/libraries',
          NODE_OPTIONS: '--require=/synthetic/hook.js',
          ARM_SERVICE_TOKEN: 'FAKE_SECRET-ambient',
        },
        encoding: 'utf8',
        timeout: 4500,
      });
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trim().split('\n');
      assert.ok(lines.includes('selection=arm-b'), result.stdout);
      assert.ok(lines.includes(`path=${armB.RECIPE_LIBRARY_PATH}`), result.stdout);
      for (const dropped of [
        'UNDECLARED_SETTING',
        'SHARED_SETTING',
        'ARM_SERVICE_TOKEN',
        'PGPASSWORD',
        'NODE_OPTIONS',
        'OTHER_ARM_SELECTION',
      ])
        assert.ok(!lines.includes(dropped), `${dropped} reached the worker`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('the first trial launch freezes its project values and retained launches reuse them', async (t) => {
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
  updateRun(run.id, { domain: 'arm-b', engineState: blindRun('/synthetic', 'arm-b').engineState });
  const worker = { projectJson, vars: makeVars({ domain: 'arm-c' }), runDomain: 'arm-b' };
  const stored = () => getRun(run.id)?.engineState?.evalExperiment?.blind?.isolation;
  if (process.getuid?.() !== 0) {
    // A failed write leaves nothing frozen in memory, so the retry below persists again.
    mkdirSync(runsDirectory(), { recursive: true });
    chmodSync(runsDirectory(), 0o500);
    try {
      await assert.rejects(blindTrialDispatchBoundary(getRun(run.id), worker));
    } finally {
      chmodSync(runsDirectory(), 0o700);
    }
    assert.equal(stored()?.projectEnvironment, undefined);
  }
  const first = await blindTrialDispatchBoundary(getRun(run.id), worker);
  assert.deepEqual(first?.projectEnvironment, armB);
  assert.deepEqual(stored()?.projectEnvironment, armB);
  // The awaited write reached the run file a restarted gateway recovers from.
  const onDisk: Run = JSON.parse(
    readFileSync(path.join(runsDirectory(), `${run.id}.json`), 'utf8'),
  );
  assert.deepEqual(onDisk.engineState?.evalExperiment?.blind?.isolation?.projectEnvironment, armB);
  const changed: RawProjectJson = {
    command_env: {
      domains: {
        'arm-b': {
          set: { RECIPE_LIBRARY_SELECTION: 'every-library' },
          blind_environment: ['RECIPE_LIBRARY_SELECTION'],
        },
      },
    },
  };
  const retained = await blindTrialDispatchBoundary(getRun(run.id), {
    ...worker,
    projectJson: changed,
  });
  assert.deepEqual(retained?.projectEnvironment, armB);
  assert.deepEqual(stored()?.projectEnvironment, armB);
});
