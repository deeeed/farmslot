import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import { applyProjectCommandEnv, blindProjectEnvironment } from '../core/project-env.js';

import { blindTrialDispatchBoundary, withBlindTrialBoundary } from './blind-git.js';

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

function blindRun(capsulePath: string, domain: string): Run {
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
          },
        },
      },
    },
  };
}

test('blind project environment keeps only listed overlay names, never credentials', () => {
  assert.deepEqual(blindProjectEnvironment(projectJson, 'arm-b'), [
    'RECIPE_LIBRARY_PATH',
    'RECIPE_LIBRARY_SELECTION',
  ]);
  assert.deepEqual(blindProjectEnvironment(projectJson, 'arm-c'), ['OTHER_ARM_SELECTION']);
  assert.deepEqual(blindProjectEnvironment(projectJson, 'arm-d'), []);
  assert.deepEqual(blindProjectEnvironment(projectJson, null), []);
  assert.deepEqual(blindProjectEnvironment({}, 'arm-b'), []);
});

test(
  'a blind worker receives its declared library selection and still loses undeclared names',
  { skip: process.platform !== 'darwin' && 'sandbox-exec is macOS only' },
  () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'blind-project-env-'));
    try {
      const boundary = path.join(root, 'boundary');
      mkdirSync(path.join(boundary, 'bin'), { recursive: true });
      mkdirSync(path.join(root, 'tmp'));
      symlinkSync(path.join(root, 'tmp'), path.join(boundary, 'tmp'));
      writeFileSync(path.join(boundary, 'sandbox.sb'), '(version 1)\n(allow default)\n');
      const domain = 'arm-b';
      const trialBoundary = blindTrialDispatchBoundary(blindRun(root, domain), projectJson, {
        domain: 'arm-c',
      });
      assert.ok(trialBoundary);
      const worker = withBlindTrialBoundary(
        // Names and the selection value only; the credential value never prints.
        `/usr/bin/env | /usr/bin/cut -d= -f1; echo "selection=$RECIPE_LIBRARY_SELECTION"`,
        trialBoundary,
      );
      const result = spawnSync(
        '/bin/sh',
        ['-c', applyProjectCommandEnv(projectJson, worker, { domain })],
        {
          env: { PATH: '/usr/bin:/bin', HOME: root, UNDECLARED_SETTING: 'ambient' },
          encoding: 'utf8',
          timeout: 4500,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trim().split('\n');
      assert.ok(lines.includes('selection=arm-b'), result.stdout);
      assert.ok(lines.includes('RECIPE_LIBRARY_PATH'));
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
